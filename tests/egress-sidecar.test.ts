import { describe, expect, test } from "bun:test";
import { createServer as createTcpServer, connect as connectNet, type Server, type Socket } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { loadListenerEndpoints, parseEgressConfig, parseProxyEndpoint } from "../apps/egress-sidecar/src/config";
import { selectDialAddress, startProxyListener, type ProxyListener } from "../apps/egress-sidecar/src/proxy";
import { pac, startEgressSidecar } from "../apps/egress-sidecar/src/server";
import { evaluateTailscaleExitStatus } from "../apps/egress-sidecar/src/tailscale-exit";
import { exitPolicyAllowsWeb, identityToFingerprint, parseConsensusRelays } from "../apps/egress-sidecar/src/tor-geo";
import { parseBrowserSessionCreate } from "@browser-fabric/contracts";
import { builtInEgressPolicies, egressSidecarListeners, internalEgressPacUrl } from "@browser-fabric/policy";

const nextPort = (() => {
  let value = 24_000 + Math.floor(Math.random() * 1_000);
  return () => value++;
})();

async function listen(server: Server, host = "127.0.0.1", port = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => { server.removeListener("listening", onListening); reject(error); };
    const onListening = () => { server.removeListener("error", onError); resolve(); };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
  return (server.address() as { port: number }).port;
}

async function close(server: Server): Promise<void> {
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

async function closeProxy(listener: ProxyListener): Promise<void> {
  await listener.close().catch(() => undefined);
}

function rawProxyRequest(port: number, payload: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connectNet({ host: "127.0.0.1", port });
    let output = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("proxy request timed out")); }, 10_000);
    socket.on("connect", () => socket.write(payload));
    socket.on("data", (chunk) => { output += chunk.toString("latin1"); });
    socket.on("error", (error) => { clearTimeout(timer); reject(error); });
    socket.on("close", () => { clearTimeout(timer); resolve(output); });
  });
}

function testListener(input: Partial<Parameters<typeof startProxyListener>[0]> & { port: number }): Parameters<typeof startProxyListener>[0] {
  return { id: "test", mode: "direct", ...input };
}

describe("Fabric egress sidecar", () => {
  test("validates immutable policy config and generates a fail-closed PAC", () => {
    const config = parseEgressConfig({
      version: 1,
      listeners: [
        { id: "direct", port: 11_000, mode: "direct" },
        { id: "proxy", port: 11_001, mode: "proxy", upstreamUrls: ["http://proxy.example:8080"] },
      ],
      policies: [{ ref: "egress_test@1", defaultListenerId: "proxy", fallbackListenerIds: ["direct"], rules: [{ listenerId: "direct", pathExtensions: [".js"] }] }],
    });
    expect(config.listeners).toHaveLength(2);
    const script = pac(config.policies[0]!, new Map([["direct", 11_000], ["proxy", 11_001]]));
    expect(script).toContain("FindProxyForURL");
    expect(script).toContain("PROXY fabric-egress-sidecar:11001; PROXY fabric-egress-sidecar:11000");
    expect(script).not.toContain("DIRECT");
    expect(() => parseEgressConfig({ version: 1, listeners: [{ id: "bad", port: 11_000, mode: "direct", upstreamUrls: ["http://proxy.example"] }], policies: [{ ref: "egress_test@1", defaultListenerId: "bad" }] })).toThrow();
    expect(parseProxyEndpoint("socks5h://user:pass@proxy.example:1234", true)).toMatchObject({ protocol: "socks5h", host: "proxy.example", port: 1234, username: "user", password: "pass" });
  });

  test("allows an optional upstream credential to be provisioned after sidecar startup", async () => {
    const config = parseEgressConfig({
      version: 1,
      listeners: [
        { id: "optional", port: nextPort(), mode: "proxy", upstreamSecretFile: "/run/secrets/not-yet-provisioned", optional: true },
        { id: "fallback", port: nextPort(), mode: "proxy", fallbackToDirect: true, optional: true },
      ],
      policies: [{ ref: "egress_optional@1", defaultListenerId: "optional" }],
    });
    expect(config.listeners[0]?.optional).toBe(true);
    await expect(loadListenerEndpoints(config.listeners[0]!)).resolves.toEqual([]);
    const fallback = startProxyListener(config.listeners[1]!, []);
    await fallback.ready();
    await closeProxy(fallback);
  });

  test("the compose sidecar serves a listener and PAC policy for every built-in egress policy, without solver keys", async () => {
    const config = parseEgressConfig(await Bun.file(new URL("../deploy/compose/egress-sidecar.json", import.meta.url)).json());
    const listeners = new Map(config.listeners.map((listener) => [listener.id, listener]));
    // Each built-in policy is served by the listener of its own name.
    for (const policy of builtInEgressPolicies) {
      expect(config.policies.find((entry) => entry.ref === policy.ref)?.defaultListenerId).toBe(policy.family);
      expect(listeners.has(policy.family)).toBe(true);
    }
    for (const listener of Object.values(egressSidecarListeners)) expect(listeners.get(listener.id)?.port).toBe(listener.port);
    // The proxy listener's upstream URL lives only in a Docker secret and stays fail-closed until set.
    expect(listeners.get("proxy")).toMatchObject({ mode: "proxy", upstreamSecretFile: "/run/secrets/egress_proxy_upstreams", optional: true });
    expect(listeners.get("proxy")?.fallbackToDirect).toBeUndefined();
    expect(listeners.get("tor")).toMatchObject({ mode: "proxy", upstreamUrls: ["socks5h://fabric-tor:9050"] });
    // The token providers and the AI gateway the CAPTCHA guardian's model is served from.
    expect(listeners.get("captcha-solver")?.allowedHostnameSuffixes).toEqual(["dbcapi.me", "anti-captcha.com", "ollama.samuelscheit.com"]);
    const stack = await Bun.file(new URL("../deploy/compose/compose.yml", import.meta.url)).text();
    const egressBlock = stack.slice(stack.indexOf("  fabric-egress-sidecar:"), stack.indexOf("\n  fabric-tor:"));
    expect(egressBlock).toContain("egress_proxy_upstreams");
    // The solver listener is credential-free: provider and model keys are mounted only into the manager.
    const managerStart = stack.indexOf("\n  fabric-worker-manager:\n");
    const managerBlock = stack.slice(managerStart, stack.indexOf("\n  fabric-", managerStart + 1));
    for (const solverSecret of ["deathbycaptcha_username", "deathbycaptcha_password", "anticaptcha_client_key", "llm_captcha_api_key"]) {
      expect(egressBlock).not.toContain(solverSecret);
      expect(managerBlock).toContain(`/run/secrets/${solverSecret}`);
    }
  });

  test("validates a direct listener's preferred address family and dials it when published", () => {
    const parse = (listener: Record<string, unknown>) => parseEgressConfig({ version: 1, listeners: [{ id: "direct", port: 11_000, mode: "direct", ...listener }], policies: [{ ref: "egress_test@1", defaultListenerId: "direct" }] });
    expect(parse({ preferredAddressFamily: 6 }).listeners[0]?.preferredAddressFamily).toBe(6);
    expect(() => parse({ preferredAddressFamily: 5 })).toThrow(/4 or 6/);
    expect(() => parseEgressConfig({ version: 1, listeners: [{ id: "proxy", port: 11_000, mode: "proxy", upstreamUrls: ["http://proxy.example:8080"], preferredAddressFamily: 6 }], policies: [{ ref: "egress_test@1", defaultListenerId: "proxy" }] })).toThrow(/only for direct/);

    const dualStack = [{ address: "104.21.0.1", family: 4 }, { address: "2a06:98c1:3121::2", family: 6 }];
    expect(selectDialAddress(dualStack, false, 6)).toBe("2a06:98c1:3121::2");
    expect(selectDialAddress(dualStack, false)).toBe("104.21.0.1");
    // A provider CDN without AAAA records stays reachable over IPv4.
    expect(selectDialAddress([{ address: "104.21.0.1", family: 4 }], false, 6)).toBe("104.21.0.1");
    // The preference never selects a private address.
    expect(selectDialAddress([{ address: "104.21.0.1", family: 4 }, { address: "fd00::1", family: 6 }], false, 6)).toBe("104.21.0.1");
  });

  test("forwards direct HTTP traffic and rejects private targets by default", async () => {
    const origin = createHttpServer((request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end(`origin:${request.url}`);
    });
    const originPort = await listen(origin);
    const directPort = nextPort();
    const direct = startProxyListener(testListener({ port: directPort, allowPrivateTargets: true }), []);
    await direct.ready();
    try {
      const response = await rawProxyRequest(directPort, `GET http://127.0.0.1:${originPort}/asset HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`);
      expect(response).toContain("200 OK");
      expect(response).toContain("origin:/asset");
    } finally {
      await closeProxy(direct);
      await close(origin);
    }

    const blockedPort = nextPort();
    const blocked = startProxyListener(testListener({ id: "blocked", port: blockedPort }), []);
    await blocked.ready();
    try {
      const response = await rawProxyRequest(blockedPort, `GET http://127.0.0.1:${originPort}/private HTTP/1.1\r\nHost: 127.0.0.1:${originPort}\r\nConnection: close\r\n\r\n`);
      expect(response).toContain("403");
    } finally {
      await closeProxy(blocked);
    }
  });

  test("forwards authenticated HTTP proxy traffic without leaking client proxy headers", async () => {
    const proxy = createTcpServer();
    const proxySockets = new Set<Socket>();
    let connectRequest = "";
    let tunneledRequest = "";
    proxy.on("connection", (socket) => {
      proxySockets.add(socket);
      socket.once("close", () => proxySockets.delete(socket));
      let buffer = "";
      const onData = (chunk: Buffer) => {
        buffer += chunk.toString("latin1");
        const boundary = buffer.indexOf("\r\n\r\n");
        if (boundary < 0) return;
        socket.pause();
        connectRequest = buffer.slice(0, boundary + 4);
        tunneledRequest = buffer.slice(boundary + 4);
        socket.removeListener("data", onData);
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (tunneledRequest.includes("GET ")) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nproxy-body");
        else {
          socket.on("data", (body) => {
            tunneledRequest += body.toString("latin1");
            if (tunneledRequest.includes("GET ")) socket.end("HTTP/1.1 200 OK\r\nContent-Length: 10\r\nConnection: close\r\n\r\nproxy-body");
          });
          socket.resume();
        }
      };
      socket.on("data", onData);
    });
    const proxyPort = await listen(proxy);
    const listenerPort = nextPort();
    const listener = startProxyListener({ id: "proxy", port: listenerPort, mode: "proxy", allowPrivateTargets: true }, [parseProxyEndpoint(`http://proxy-user:proxy-pass@127.0.0.1:${proxyPort}`, true)]);
    await listener.ready();
    try {
      const response = await rawProxyRequest(listenerPort, "GET http://example.test/page HTTP/1.1\r\nHost: example.test\r\nProxy-Authorization: Basic Y2xpZW50OmNyZWRlbnRpYWw=\r\nConnection: close\r\n\r\n");
      expect(response).toContain("proxy-body");
      expect(connectRequest).toContain("CONNECT example.test:80 HTTP/1.1");
      expect(connectRequest).toContain(`Proxy-Authorization: Basic ${Buffer.from("proxy-user:proxy-pass").toString("base64")}`);
      expect(tunneledRequest).toContain("GET /page HTTP/1.1");
      expect(tunneledRequest).not.toContain("client:credential");
    } finally {
      await closeProxy(listener);
      for (const socket of proxySockets) socket.destroy();
      await close(proxy);
    }
  });

  test("preserves SOCKS5H remote-DNS semantics", async () => {
    const socks = createTcpServer();
    const sockets = new Set<Socket>();
    let connectHost = "";
    socks.on("connection", (socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      let buffer = Buffer.alloc(0);
      let greeted = false;
      let connected = false;
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
        if (!greeted) {
          if (buffer.length < 3) return;
          expect(buffer[0]).toBe(5);
          expect(buffer[2]).toBe(0);
          socket.write(Buffer.from([5, 0]));
          greeted = true;
          buffer = buffer.subarray(3);
        }
        if (!connected && buffer.length >= 7 && buffer[0] === 5 && buffer[1] === 1) {
          const type = buffer[3];
          if (type !== 3) return;
          const length = buffer[4]!;
          if (buffer.length < 7 + length) return;
          connectHost = buffer.subarray(5, 5 + length).toString("utf8");
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
          buffer = buffer.subarray(7 + length);
          connected = true;
        }
        if (connected && buffer.includes("GET ")) {
          socket.end("HTTP/1.1 200 OK\r\nContent-Length: 8\r\nConnection: close\r\n\r\nsocks-ok");
          buffer = Buffer.alloc(0);
        }
      });
    });
    const socksPort = await listen(socks);
    const listenerPort = nextPort();
    const listener = startProxyListener({ id: "socks", port: listenerPort, mode: "proxy" }, [parseProxyEndpoint(`socks5h://127.0.0.1:${socksPort}`, true)]);
    await listener.ready();
    try {
      const response = await rawProxyRequest(listenerPort, "GET http://remote.example/page HTTP/1.1\r\nHost: remote.example\r\nConnection: close\r\n\r\n");
      expect(response).toContain("socks-ok");
      expect(connectHost).toBe("remote.example");
    } finally {
      await closeProxy(listener);
      for (const socket of sockets) socket.destroy();
      await close(socks);
    }
  });

  test("pins Tor circuits to the requested country via ControlPort while keeping default Tor unpinned", async () => {
    const idFor = (byte: number) => Buffer.alloc(20, byte).toString("base64").replace(/=+$/, "");
    const guardFp = identityToFingerprint(idFor(0x11))!;
    const middleFp = identityToFingerprint(idFor(0x22))!;
    const plExitFp = identityToFingerprint(idFor(0x33))!;
    const plNonWebExitFp = identityToFingerprint(idFor(0x35))!;
    const deExitFp = identityToFingerprint(idFor(0x44))!;
    // Modern Tor uses microdescriptors: `ns/all` carries `r`/`s`/`w` lines without `p ` lines,
    // and exit policies are queried on demand via `GETINFO md/id/<fingerprint>`.
    const consensus = [
      `r GuardOne ${idFor(0x11)} digest 2026-12-02 12:00:00 198.51.100.1 9001 0`,
      "s Fast Guard Running Stable Valid",
      "w Bandwidth=5000",
      `r MiddleOne ${idFor(0x22)} digest 2026-12-02 12:00:00 198.52.100.2 9001 0`,
      "s Fast Running Stable Valid",
      "w Bandwidth=5000",
      `r PolandNonWeb ${idFor(0x35)} digest 2026-12-02 12:00:00 203.0.113.11 9001 0`,
      "s Exit Fast Running Stable Valid",
      "w Bandwidth=5000",
      `r PolandExit ${idFor(0x33)} digest 2026-12-02 12:00:00 203.0.113.10 9001 0`,
      "s Exit Fast Running Stable Valid",
      "w Bandwidth=5000",
      `r GermanyExit ${idFor(0x44)} digest 2026-12-02 12:00:00 203.0.114.20 9001 0`,
      "s Exit Fast Running Stable Valid",
      "w Bandwidth=5000",
    ].join("\r\n");

    expect(parseConsensusRelays(consensus)).toHaveLength(5);
    expect(exitPolicyAllowsWeb("p accept 80,443")).toBe(true);
    expect(exitPolicyAllowsWeb("p accept 80")).toBe(false);
    expect(exitPolicyAllowsWeb("p reject 1-65535")).toBe(false);
    expect(exitPolicyAllowsWeb("p reject 25,119")).toBe(true);

    const extendedPaths: string[] = [];
    const attachedStreams: Array<{ streamId: string; circuitId: string }> = [];
    let controlSocket: Socket | undefined;
    let nextCircuitId = 100;
    let nextStreamId = 1;

    const control = createTcpServer((socket) => {
      controlSocket = socket;
      let buf = "";
      socket.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        for (;;) {
          const idx = buf.indexOf("\r\n");
          if (idx < 0) break;
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          if (line.startsWith("AUTHENTICATE") || line.startsWith("SETEVENTS") || line.startsWith("SETCONF") || line.startsWith("CLOSESTREAM")) {
            socket.write("250 OK\r\n");
          } else if (line === "GETINFO ns/all") {
            socket.write(`250+ns/all=\r\n${consensus}\r\n.\r\n250 OK\r\n`);
          } else if (line.startsWith("GETINFO ip-to-country/")) {
            const keys = line.slice("GETINFO ".length).split(" ");
            const map: Record<string, string> = { "203.0.113.10": "pl", "203.0.113.11": "pl", "203.0.114.20": "de" };
            for (const key of keys) {
              const ip = key.slice("ip-to-country/".length);
              socket.write(`250-${key}=${map[ip] ?? "??"}\r\n`);
            }
            socket.write("250 OK\r\n");
          } else if (line.startsWith("GETINFO md/id/")) {
            const fp = line.slice("GETINFO md/id/".length).trim();
            const policy = fp === plNonWebExitFp ? "p accept 6667" : "p accept 80,443";
            socket.write(`250+md/id/${fp}=\r\n${policy}\r\n.\r\n250 OK\r\n`);
          } else if (line.startsWith("EXTENDCIRCUIT 0 ")) {
            const path = line.slice("EXTENDCIRCUIT 0 ".length);
            extendedPaths.push(path);
            const id = String(nextCircuitId++);
            socket.write(`250 EXTENDED ${id}\r\n`);
            queueMicrotask(() => socket.write(`650 CIRC ${id} BUILT ${path}\r\n`));
          } else if (line.startsWith("ATTACHSTREAM ")) {
            const [, streamId, circuitId] = line.split(" ");
            attachedStreams.push({ streamId: streamId!, circuitId: circuitId! });
            socket.write("250 OK\r\n");
          }
        }
      });
    });

    const socks = createTcpServer((socket) => {
      let buffer = Buffer.alloc(0);
      let greeted = false;
      let connected = false;
      socket.on("data", (chunk) => {
        buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
        if (!greeted) {
          if (buffer.length < 3) return;
          socket.write(Buffer.from([5, 0]));
          greeted = true;
          buffer = buffer.subarray(3);
        }
        if (!connected && buffer.length >= 7 && buffer[0] === 5 && buffer[1] === 1) {
          const length = buffer[4]!;
          if (buffer.length < 7 + length) return;
          const streamId = String(nextStreamId++);
          controlSocket?.write(`650 STREAM ${streamId} NEW 0 example.test:80 SOURCE_ADDR=127.0.0.1:${socket.remotePort} PURPOSE=USER\r\n`);
          socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]));
          buffer = buffer.subarray(7 + length);
          connected = true;
        }
        if (connected && buffer.includes("GET ")) {
          socket.end("HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\ntor-ok");
          buffer = Buffer.alloc(0);
        }
      });
    });

    const controlPort = await listen(control);
    const socksPort = await listen(socks);
    const directPort = nextPort();
    const torPort = nextPort();
    const sidecar = await startEgressSidecar({
      pacPort: 0,
      pacHost: "127.0.0.1",
      bindHost: "127.0.0.1",
      config: parseEgressConfig({
        version: 1,
        listeners: [
          { id: "direct", port: directPort, mode: "direct" },
          {
            id: "tor",
            port: torPort,
            mode: "proxy",
            upstreamUrls: [`socks5h://127.0.0.1:${socksPort}`],
            torControl: { host: "127.0.0.1", port: controlPort, password: "test" },
          },
        ],
        policies: [
          { ref: "egress_direct@1", defaultListenerId: "direct" },
          { ref: "egress_tor@1", defaultListenerId: "tor" },
        ],
      }),
    });

    try {
      // Non-Tor policies reject ?country=PL fail-closed.
      const nonTorPac = await fetch(`${sidecar.pacBaseUrl}/pac/egress_direct%401?country=PL`);
      expect(nonTorPac.status).toBe(404);

      // Country-pinned Tor PAC allocates a dedicated listener port.
      const plPacRes = await fetch(`${sidecar.pacBaseUrl}/pac/egress_tor%401?country=PL`);
      expect(plPacRes.status).toBe(200);
      const plPacText = await plPacRes.text();
      expect(plPacText).not.toContain("DIRECT");
      const portMatch = /PROXY 127\.0\.0\.1:(\d+)/.exec(plPacText);
      expect(portMatch).not.toBeNull();
      const plProxyPort = Number(portMatch![1]);
      expect(plProxyPort).not.toBe(torPort);

      // Request through the PL listener builds a 3-hop circuit ending at PolandExit and attaches to it.
      const plResponse = await rawProxyRequest(plProxyPort, "GET http://example.test/page HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n");
      expect(plResponse).toContain("tor-ok");
      expect(extendedPaths).toEqual([`$${guardFp},$${middleFp},$${plExitFp}`]);
      expect(extendedPaths[0]).not.toContain(deExitFp);

      // Unpinned default Tor listener attaches streams to circuit 0 (Tor's normal routing).
      const defaultResponse = await rawProxyRequest(torPort, "GET http://example.test/page HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n");
      expect(defaultResponse).toContain("tor-ok");
      await Bun.sleep(50);
      expect(attachedStreams).toEqual([
        { streamId: "1", circuitId: "100" },
        { streamId: "2", circuitId: "0" },
      ]);

      // A country with zero Tor exit relays fails closed (502), never falling back to another country.
      const zzPacRes = await fetch(`${sidecar.pacBaseUrl}/pac/egress_tor%401?country=ZZ`);
      expect(zzPacRes.status).toBe(200);
      const zzPort = Number(/PROXY 127\.0\.0\.1:(\d+)/.exec(await zzPacRes.text())![1]);
      const zzResponse = await rawProxyRequest(zzPort, "GET http://example.test/page HTTP/1.1\r\nHost: example.test\r\nConnection: close\r\n\r\n");
      expect(zzResponse).toContain("502 Bad Gateway");

      // Policy PAC URL builder & contract parser validate and normalize egressCountry.
      const torPolicy = builtInEgressPolicies.find((entry) => entry.ref === "egress_tor@1")!;
      expect(internalEgressPacUrl(torPolicy, { country: "pl" })).toBe("http://fabric-egress-sidecar:8080/pac/egress_tor%401?country=PL");
      expect(() => internalEgressPacUrl(torPolicy, { country: "POL" })).toThrow();
      const parsed = parseBrowserSessionCreate({
        project: "project_test",
        idempotencyKey: "k1",
        runtime: "chrome",
        browserRecipeRef: "recipe_chrome@1",
        leaseMode: "clone",
        egressPolicyRef: "egress_tor@1",
        egressCountry: "pl",
        artifactPolicyRef: "artifact-policy_standard-30-days@1",
        ttlSeconds: 300,
      });
      expect(parsed.egressCountry).toBe("PL");
    } finally {
      await sidecar.close();
      await close(socks);
      await close(control);
    }
  });

  test("fails closed when a Tailscale exit node stops advertising or goes offline instead of leaking host IP", async () => {
    const healthyStatus = () => ({
      BackendState: "Running",
      ExitNodeStatus: { ID: "nExit1", Online: true },
      Peer: {
        peer1: { ID: "nExit1", HostName: "mac", ExitNode: true, ExitNodeOption: true, Online: true },
      },
    });
    expect(evaluateTailscaleExitStatus(healthyStatus())).toEqual({ ok: true, exitNodeId: "nExit1", hostName: "mac" });
    expect(evaluateTailscaleExitStatus({ ...healthyStatus(), BackendState: "Stopped" }).ok).toBe(false);
    expect(evaluateTailscaleExitStatus({ ...healthyStatus(), ExitNodeStatus: null }).ok).toBe(false);
    expect(evaluateTailscaleExitStatus({ ...healthyStatus(), ExitNodeStatus: { ID: "nExit1", Online: false } }).ok).toBe(false);
    expect(evaluateTailscaleExitStatus({
      BackendState: "Running",
      ExitNodeStatus: { ID: "nExit1", Online: true },
      Peer: { peer1: { ID: "nExit1", HostName: "mac", ExitNode: true, ExitNodeOption: false, Online: true } },
    }).ok).toBe(false);

    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "fabric-ts-guard-"));
    const socketPath = join(dir, "tailscaled.sock");
    let advertising = true;
    let upstreamHits = 0;

    const tailscaleApi = createHttpServer((req, res) => {
      if (req.url !== "/localapi/v0/status") {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        BackendState: "Running",
        ExitNodeStatus: { ID: "nExit1", Online: true },
        Peer: {
          peer1: { ID: "nExit1", HostName: "mac", ExitNode: true, ExitNodeOption: advertising, Online: true },
        },
      }));
    });
    await new Promise<void>((resolve, reject) => {
      tailscaleApi.once("error", reject);
      tailscaleApi.listen(socketPath, resolve);
    });

    const upstream = createTcpServer((socket) => {
      upstreamHits++;
      let req = "";
      socket.on("data", (chunk) => {
        req += chunk.toString("latin1");
        if (req.includes("\r\n\r\n")) {
          socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          socket.once("data", () => {
            socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok");
          });
        }
      });
    });
    const upstreamPort = await listen(upstream);
    const listenerPort = nextPort();
    const prevLocalMode = process.env.FABRIC_EGRESS_LOCAL_MODE;
    process.env.FABRIC_EGRESS_LOCAL_MODE = "1";
    let sidecar: Awaited<ReturnType<typeof startEgressSidecar>> | undefined;
    try {
      const config = parseEgressConfig({
        version: 1,
        listeners: [
          {
            id: "residential",
            port: listenerPort,
            bindHost: "127.0.0.1",
            mode: "proxy",
            upstreamUrls: [`http://127.0.0.1:${upstreamPort}`],
            allowPrivateTargets: true,
            tailscaleExitGuard: { socketPath, cacheMs: 0 },
          },
        ],
        policies: [{ ref: "egress_residential@1", defaultListenerId: "residential" }],
      });
      sidecar = await startEgressSidecar({ config, pacPort: 0, pacHost: "127.0.0.1", bindHost: "127.0.0.1" });

      // While exit node is advertising (ExitNodeOption: true), traffic succeeds.
      const okResp = await rawProxyRequest(listenerPort, "GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n");
      expect(okResp).toContain("200 OK");
      expect(upstreamHits).toBe(1);

      // Once ExitNodeOption flips false, the listener fails closed (502) and never dials upstream.
      advertising = false;
      const blockedResp = await rawProxyRequest(listenerPort, "GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n");
      expect(blockedResp).toContain("502 Bad Gateway");
      expect(upstreamHits).toBe(1);
    } finally {
      if (prevLocalMode === undefined) delete process.env.FABRIC_EGRESS_LOCAL_MODE;
      else process.env.FABRIC_EGRESS_LOCAL_MODE = prevLocalMode;
      await sidecar?.close();
      await close(upstream);
      await close(tailscaleApi);
      await rm(dir, { recursive: true, force: true });
    }
  });
});
