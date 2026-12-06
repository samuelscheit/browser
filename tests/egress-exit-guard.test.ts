import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer as createHttpServer, type IncomingMessage, type Server as HttpServer } from "node:http";
import { createServer as createTcpServer, connect as connectNet, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEgressConfig } from "../apps/egress-sidecar/src/config";
import { createEgressIpProbe, parseEchoResponse } from "../apps/egress-sidecar/src/egress-ip-probe";
import { startEgressSidecar } from "../apps/egress-sidecar/src/server";
import {
  DEFAULT_EXIT_MONITOR_TIMING,
  TailscaleExitMonitor,
  evaluateTailscaleExitStatus,
  nextHealAction,
  type HealEpisode,
} from "../apps/egress-sidecar/src/tailscale-exit";
import { tailscaleLocalApi, type TailscaleLocalApi } from "../apps/egress-sidecar/src/tailscale-localapi";

const EXIT_ID = "nExit1";
const RESIDENTIAL_IP = "198.51.100.7";
const HOST_IP = "203.0.113.10";

interface StatusShape {
  backend?: string;
  exitNodeId?: string | null;
  exitStatusOnline?: boolean;
  peerOnline?: boolean;
  exitNode?: boolean;
  exitNodeOption?: boolean;
  peerAbsent?: boolean;
}

function status(shape: StatusShape = {}): unknown {
  const exitNodeId = shape.exitNodeId === undefined ? EXIT_ID : shape.exitNodeId;
  return {
    BackendState: shape.backend ?? "Running",
    ExitNodeStatus: exitNodeId === null ? null : { ID: exitNodeId, Online: shape.exitStatusOnline ?? true },
    Peer: shape.peerAbsent ? {} : {
      "nodekey:mac": { ID: EXIT_ID, HostName: "mac", Online: shape.peerOnline ?? true, ExitNode: shape.exitNode ?? true, ExitNodeOption: shape.exitNodeOption ?? true },
      "nodekey:other": { ID: "nOther", HostName: "respond5", Online: true, ExitNode: false, ExitNodeOption: true },
    },
  };
}

describe("evaluateTailscaleExitStatus decision table", () => {
  const cases: [string, unknown, { ok: boolean; healable?: boolean; reason?: RegExp }][] = [
    ["healthy", status(), { ok: true }],
    // The 2026-12-06 incident: ExitNodeStatus.Online stayed false while traffic worked (tailscale#16245).
    ["ExitNodeStatus.Online false", status({ exitStatusOnline: false }), { ok: true }],
    ["peer Online false", status({ peerOnline: false }), { ok: true }],
    // The leak this guard exists for: a userspace exit dials the host IP once the peer stops advertising.
    ["peer stopped advertising", status({ exitNodeOption: false }), { ok: false, healable: true, reason: /not advertising/ }],
    ["peer not active as exit node", status({ exitNode: false }), { ok: false, healable: true, reason: /not active as exit node/ }],
    ["exit node absent from peer table", status({ peerAbsent: true }), { ok: false, healable: true, reason: /absent from peer table/ }],
    ["no exit node selected", status({ exitNodeId: null }), { ok: false, healable: true, reason: /no active exit node/ }],
    ["empty exit node id", status({ exitNodeId: "" }), { ok: false, healable: true, reason: /no active exit node/ }],
    ["backend Starting", status({ backend: "Starting" }), { ok: false, healable: true, reason: /Starting/ }],
    ["backend Stopped", status({ backend: "Stopped" }), { ok: false, healable: true, reason: /Stopped/ }],
    ["backend NeedsLogin", status({ backend: "NeedsLogin" }), { ok: false, healable: false, reason: /NeedsLogin/ }],
    ["backend NeedsMachineAuth", status({ backend: "NeedsMachineAuth" }), { ok: false, healable: false }],
    ["payload is not an object", "Running", { ok: false, healable: false }],
    ["payload is an array", [], { ok: false, healable: false }],
    ["payload is null", null, { ok: false, healable: false }],
  ];
  for (const [name, payload, expected] of cases) {
    test(name, () => {
      const result = evaluateTailscaleExitStatus(payload);
      expect(result.ok).toBe(expected.ok);
      if (result.ok) {
        expect(result).toEqual({ ok: true, exitNodeId: EXIT_ID, hostName: "mac" });
      } else {
        expect(result.healable).toBe(expected.healable!);
        if (expected.reason) expect(result.reason).toMatch(expected.reason);
      }
    });
  }

  test("a failure that still names the selected exit node reports it for re-selection", () => {
    expect(evaluateTailscaleExitStatus(status({ exitNodeOption: false }))).toMatchObject({ ok: false, exitNodeId: EXIT_ID });
    expect(evaluateTailscaleExitStatus(status({ exitNodeId: null }))).not.toHaveProperty("exitNodeId");
  });
});

describe("nextHealAction escalation", () => {
  const timing = { ...DEFAULT_EXIT_MONITOR_TIMING, failuresBeforeReselect: 2, failuresBeforeRestart: 2, restartBackoffMs: 60_000, restartBackoffMaxMs: 240_000 };
  const episode = (input: Partial<HealEpisode>): HealEpisode => ({ failuresSinceAction: 0, restarts: 0, ...input });

  test("waits for the reselect threshold before acting", () => {
    expect(nextHealAction(episode({ failuresSinceAction: 0 }), 0, timing, true)).toBeUndefined();
    expect(nextHealAction(episode({ failuresSinceAction: 1 }), 0, timing, true)).toBeUndefined();
    expect(nextHealAction(episode({ failuresSinceAction: 2 }), 0, timing, true)).toBe("reselect");
  });

  test("restarts directly when no exit node is known to re-select", () => {
    expect(nextHealAction(episode({ failuresSinceAction: 2 }), 0, timing, false)).toBe("restart");
  });

  test("restarts once a re-select did not help", () => {
    const afterReselect = { lastAction: { kind: "reselect" as const, at: 1_000 } };
    expect(nextHealAction(episode({ ...afterReselect, failuresSinceAction: 1 }), 5_000, timing, true)).toBeUndefined();
    expect(nextHealAction(episode({ ...afterReselect, failuresSinceAction: 2 }), 5_000, timing, true)).toBe("restart");
  });

  test("backs off exponentially between rounds and caps the backoff", () => {
    const afterRestart = (restarts: number) => episode({ failuresSinceAction: 9, restarts, lastAction: { kind: "restart", at: 0 } });
    expect(nextHealAction(afterRestart(1), 59_999, timing, true)).toBeUndefined();
    expect(nextHealAction(afterRestart(1), 60_000, timing, true)).toBe("reselect");
    expect(nextHealAction(afterRestart(2), 119_999, timing, true)).toBeUndefined();
    expect(nextHealAction(afterRestart(2), 120_000, timing, true)).toBe("reselect");
    expect(nextHealAction(afterRestart(3), 239_999, timing, true)).toBeUndefined();
    expect(nextHealAction(afterRestart(3), 240_000, timing, true)).toBe("reselect");
    // 60s * 2^9 would be 8.5h; the cap keeps one round per 4 minutes here.
    expect(nextHealAction(afterRestart(10), 240_000, timing, true)).toBe("reselect");
  });

  test("a new round after the backoff still needs fresh failures", () => {
    const afterRestart = episode({ failuresSinceAction: 1, restarts: 1, lastAction: { kind: "restart", at: 0 } });
    expect(nextHealAction(afterRestart, 600_000, timing, true)).toBeUndefined();
  });
});

class FakeLocalApi implements TailscaleLocalApi {
  payload: unknown = status();
  unreachable = false;
  failClear = false;
  failShutdown = false;
  readonly calls: string[] = [];
  async status() {
    if (this.unreachable) throw new Error("connect ENOENT");
    return this.payload;
  }
  async setExitNode(nodeId: string) {
    this.calls.push(`setExitNode(${nodeId})`);
    if (nodeId === "" && this.failClear) throw new Error("HTTP 500");
  }
  async shutdown() {
    this.calls.push("shutdown");
    if (this.failShutdown) throw new Error("shutdown access denied by policy");
  }
}

function harness(timing: Partial<typeof DEFAULT_EXIT_MONITOR_TIMING> = {}) {
  const api = new FakeLocalApi();
  const clock = { now: 1_000_000 };
  const probes = { exit: 0, host: 0 };
  let exitResult: string | Error = RESIDENTIAL_IP;
  let hostResult: string | Error = HOST_IP;
  const events: Record<string, unknown>[] = [];
  const monitor = new TailscaleExitMonitor({
    label: "residential",
    localApi: api,
    probeExitIp: async () => { probes.exit++; if (exitResult instanceof Error) throw exitResult; return exitResult; },
    probeHostIp: async () => { probes.host++; if (hostResult instanceof Error) throw hostResult; return hostResult; },
    timing: { statusCacheMs: 5_000, ...timing },
    now: () => clock.now,
    log: (event) => events.push(event),
  });
  return {
    api, clock, probes, events, monitor,
    setExit(value: string | Error) { exitResult = value; },
    setHost(value: string | Error) { hostResult = value; },
    async refused(): Promise<string> {
      try {
        await monitor.assertReady();
      } catch (error) {
        return (error as Error).message;
      }
      throw new Error("expected the guard to refuse");
    },
  };
}

describe("TailscaleExitMonitor guard", () => {
  test("allows traffic once the probe shows a non-host exit IP", async () => {
    const h = harness();
    await h.monitor.assertReady();
    expect(h.monitor.verdict).toMatchObject({ ok: true, exitIp: RESIDENTIAL_IP, exitNodeId: EXIT_ID });
    expect(h.probes).toEqual({ exit: 1, host: 1 });
    expect(h.events).toEqual([expect.objectContaining({ event: "fabric.egress.exit_guard.healthy", exitIp: RESIDENTIAL_IP })]);
  });

  test("allows traffic while ExitNodeStatus.Online is false but the probe passes (tailscale#16245)", async () => {
    const h = harness();
    h.api.payload = status({ exitStatusOnline: false, peerOnline: false });
    await h.monitor.assertReady();
    expect(h.monitor.verdict?.ok).toBe(true);
  });

  test("refuses when the probe through the exit fails, although every flag is fine", async () => {
    const h = harness();
    h.setExit(new Error("SOCKS5 upstream rejected CONNECT"));
    expect(await h.refused()).toMatch(/probe through the exit failed: SOCKS5 upstream rejected CONNECT/);
  });

  test("refuses a leak: the exit answers with the server's own IP", async () => {
    const h = harness();
    h.setExit(HOST_IP);
    expect(await h.refused()).toMatch(`leaves from the server's own IP ${HOST_IP}`);
  });

  test("refuses when the server's own IP cannot be learned, without healing", async () => {
    const h = harness();
    h.setHost(new Error("ECONNREFUSED"));
    expect(await h.refused()).toMatch(/cannot learn the server's own IP/);
    for (let i = 0; i < 6; i++) await h.monitor.check();
    expect(h.api.calls).toEqual([]);
  });

  test("keeps the last known host IP when a later host probe fails", async () => {
    const h = harness({ hostIpTtlMs: 0 });
    await h.monitor.assertReady();
    h.setHost(new Error("ECONNREFUSED"));
    h.setExit(HOST_IP);
    expect(await h.monitor.check()).toMatchObject({ ok: false, reason: expect.stringContaining("server's own IP") });
  });

  test("re-reads the host IP when the exit IP changes, and otherwise only after its TTL", async () => {
    const h = harness({ hostIpTtlMs: 600_000 });
    await h.monitor.check();
    await h.monitor.check();
    expect(h.probes.host).toBe(1);
    // The host moved to a new IP and the exit started leaking it at the same time.
    h.setHost("203.0.113.99");
    h.setExit("203.0.113.99");
    expect(await h.monitor.check()).toMatchObject({ ok: false });
    expect(h.probes.host).toBe(2);
    h.setExit(RESIDENTIAL_IP);
    await h.monitor.check();
    expect(h.probes.host).toBe(2);
    h.clock.now += 600_000;
    await h.monitor.check();
    expect(h.probes.host).toBe(3);
  });

  test("refuses between probes as soon as the peer stops advertising, without probing", async () => {
    const h = harness();
    await h.monitor.assertReady();
    h.clock.now += 5_000;
    h.api.payload = status({ exitNodeOption: false });
    expect(await h.refused()).toMatch(/not advertising/);
    expect(h.probes.exit).toBe(1);
    // The fast path does not count toward healing; only checks do.
    expect(h.monitor.episode?.failuresSinceAction).toBe(0);
    h.monitor.close();
  });

  test("serves connections from cached status within statusCacheMs", async () => {
    const h = harness();
    await h.monitor.assertReady();
    h.api.payload = status({ exitNodeOption: false });
    h.clock.now += 4_999;
    await h.monitor.assertReady();
  });

  test("re-checks a passing verdict that is older than verdictMaxAgeMs", async () => {
    const h = harness({ verdictMaxAgeMs: 45_000 });
    await h.monitor.assertReady();
    h.clock.now += 45_001;
    h.setExit(new Error("timed out"));
    expect(await h.refused()).toMatch(/timed out/);
    expect(h.probes.exit).toBe(2);
  });

  test("refuses when tailscaled is unreachable and never heals that", async () => {
    const h = harness();
    h.api.unreachable = true;
    expect(await h.refused()).toMatch(/localapi unreachable/);
    for (let i = 0; i < 6; i++) await h.monitor.check();
    expect(h.api.calls).toEqual([]);
    expect(h.probes.exit).toBe(0);
  });

  test("coalesces concurrent checks", async () => {
    const h = harness();
    await Promise.all([h.monitor.assertReady(), h.monitor.assertReady(), h.monitor.check()]);
    expect(h.probes.exit).toBe(1);
  });
});

describe("TailscaleExitMonitor watchdog", () => {
  const timing = { failuresBeforeReselect: 2, failuresBeforeRestart: 2, restartBackoffMs: 60_000, restartBackoffMaxMs: 240_000, retryIntervalMs: 5_000 };

  test("re-selects, then restarts, then backs off, and recovers (the 2026-12-06 incident)", async () => {
    const h = harness(timing);
    await h.monitor.check();
    h.setExit(new Error("connection reset by peer"));
    const tick = async () => { h.clock.now += timing.retryIntervalMs; return h.monitor.check(); };

    await tick();
    expect(h.api.calls).toEqual([]);
    await tick();
    expect(h.api.calls).toEqual([`setExitNode()`, `setExitNode(${EXIT_ID})`]);
    await tick();
    expect(h.api.calls).toHaveLength(2);
    await tick();
    expect(h.api.calls.slice(2)).toEqual(["shutdown"]);

    // tailscaled restarts: unreachable, then Starting, then running with the path still dead.
    h.api.unreachable = true;
    for (let i = 0; i < 3; i++) await tick();
    h.api.unreachable = false;
    h.api.payload = status({ backend: "Starting" });
    await tick();
    h.api.payload = status();
    while (h.clock.now - 1_000_000 < 20_000 + 60_000) await tick();
    // The next round starts only after the 60s backoff: re-select, then a second restart.
    expect(h.api.calls).toEqual([`setExitNode()`, `setExitNode(${EXIT_ID})`, "shutdown", `setExitNode()`, `setExitNode(${EXIT_ID})`]);
    await tick();
    await tick();
    expect(h.api.calls.at(-1)).toBe("shutdown");
    expect(h.monitor.episode).toMatchObject({ restarts: 2 });

    h.setExit(RESIDENTIAL_IP);
    await tick();
    expect(h.monitor.verdict?.ok).toBe(true);
    expect(h.monitor.episode).toBeUndefined();
    expect(h.events.at(-1)).toMatchObject({ event: "fabric.egress.exit_guard.healthy", healedBy: "restart", restarts: 2 });
    await h.monitor.assertReady();
  });

  test("a re-select that fixes the path ends the outage", async () => {
    const h = harness(timing);
    await h.monitor.check();
    h.setExit(new Error("connection reset by peer"));
    await h.monitor.check();
    await h.monitor.check();
    expect(h.api.calls).toEqual([`setExitNode()`, `setExitNode(${EXIT_ID})`]);
    h.setExit(RESIDENTIAL_IP);
    await h.monitor.check();
    expect(h.monitor.verdict?.ok).toBe(true);
    expect(h.events.at(-1)).toMatchObject({ healedBy: "reselect" });
    expect(h.events.filter((event) => event.event === "fabric.egress.exit_guard.heal")).toEqual([
      expect.objectContaining({ action: "reselect", exitNodeId: EXIT_ID, ok: true, reason: expect.stringContaining("connection reset") }),
    ]);
  });

  test("restores the last known exit node when the selection is lost", async () => {
    const h = harness(timing);
    await h.monitor.check();
    h.api.payload = status({ exitNodeId: null });
    await h.monitor.check();
    await h.monitor.check();
    expect(h.api.calls).toEqual([`setExitNode()`, `setExitNode(${EXIT_ID})`]);
  });

  test("restarts when it never saw an exit node to re-select", async () => {
    const h = harness(timing);
    h.api.payload = status({ exitNodeId: null });
    await h.monitor.check();
    await h.monitor.check();
    expect(h.api.calls).toEqual(["shutdown"]);
  });

  test("heals a peer that stopped advertising (a stale netmap) and a leak", async () => {
    for (const breakIt of [(h: ReturnType<typeof harness>) => { h.api.payload = status({ exitNodeOption: false }); }, (h: ReturnType<typeof harness>) => h.setExit(HOST_IP)]) {
      const h = harness(timing);
      await h.monitor.check();
      breakIt(h);
      await h.monitor.check();
      await h.monitor.check();
      expect(h.api.calls).toEqual([`setExitNode()`, `setExitNode(${EXIT_ID})`]);
    }
  });

  test("never heals what needs a human login", async () => {
    const h = harness(timing);
    await h.monitor.check();
    h.api.payload = status({ backend: "NeedsLogin" });
    for (let i = 0; i < 10; i++) await h.monitor.check();
    expect(h.api.calls).toEqual([]);
  });

  test("re-sets the exit node even when clearing it fails", async () => {
    const h = harness(timing);
    await h.monitor.check();
    h.api.failClear = true;
    h.setExit(new Error("reset"));
    await h.monitor.check();
    await h.monitor.check();
    expect(h.api.calls).toEqual([`setExitNode()`, `setExitNode(${EXIT_ID})`]);
    expect(h.events.at(-1)).toMatchObject({ event: "fabric.egress.exit_guard.heal", action: "reselect", ok: false, error: "HTTP 500" });
  });

  test("a refused restart still waits for the backoff instead of retrying every tick", async () => {
    const h = harness(timing);
    await h.monitor.check();
    h.api.failShutdown = true;
    h.setExit(new Error("reset"));
    for (let i = 0; i < 4; i++) await h.monitor.check();
    expect(h.api.calls).toEqual([`setExitNode()`, `setExitNode(${EXIT_ID})`, "shutdown"]);
    expect(h.events.at(-1)).toMatchObject({ action: "restart", ok: false, error: expect.stringContaining("policy") });
    for (let i = 0; i < 10; i++) await h.monitor.check();
    expect(h.api.calls).toHaveLength(3);
  });

  test("logs a failing reason once, not on every check", async () => {
    const h = harness(timing);
    h.setExit(new Error("reset"));
    h.api.failShutdown = true;
    for (let i = 0; i < 8; i++) await h.monitor.check();
    expect(h.events.filter((event) => event.event === "fabric.egress.exit_guard.failing")).toHaveLength(1);
  });

  test("the probe loop retries faster while failing and stops on close", async () => {
    const h = harness({ probeIntervalMs: 60_000, retryIntervalMs: 20 });
    h.setExit(new Error("reset"));
    h.monitor.start();
    await Bun.sleep(150);
    h.monitor.close();
    const probes = h.probes.exit;
    expect(probes).toBeGreaterThanOrEqual(3);
    await Bun.sleep(60);
    expect(h.probes.exit).toBe(probes);
  });
});

// Fixtures: a SOCKS5 "exit" that answers every tunnelled HTTP request itself, an echo server for
// the direct (host) probe, and a fake tailscaled localapi on a Unix socket.

type ExitMode = "residential" | "leak" | "reset" | "hang";

function startFakeExit(): { server: Server; mode: { value: ExitMode }; tunnels: string[] } {
  const mode = { value: "residential" as ExitMode };
  const tunnels: string[] = [];
  const server = createTcpServer((socket) => {
    let buffered = Buffer.alloc(0);
    let stage: "greeting" | "request" | "tunnel" = "greeting";
    socket.on("error", () => undefined);
    socket.on("data", (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (stage === "greeting" && buffered.length >= 3) {
        buffered = buffered.subarray(2 + buffered[1]!);
        stage = "request";
        if (mode.value === "reset") { socket.destroy(); return; }
        socket.write(Buffer.from([5, 0]));
      }
      if (stage === "request" && buffered.length >= 5) {
        const atyp = buffered[3];
        const length = atyp === 1 ? 4 : atyp === 4 ? 16 : 1 + buffered[4]!;
        if (buffered.length < 4 + length + 2) return;
        const host = atyp === 3 ? buffered.subarray(5, 4 + length).toString("utf8") : "ip";
        buffered = buffered.subarray(4 + length + 2);
        stage = "tunnel";
        if (mode.value === "hang") return;
        tunnels.push(host);
        socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
      }
      if (stage === "tunnel" && buffered.includes("\r\n\r\n")) {
        const ip = mode.value === "leak" ? HOST_IP : RESIDENTIAL_IP;
        socket.end(`HTTP/1.1 200 OK\r\nContent-Length: ${ip.length}\r\nConnection: close\r\n\r\n${ip}`);
      }
    });
  });
  return { server, mode, tunnels };
}

function body(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let text = "";
    req.on("data", (chunk) => { text += chunk; });
    req.on("end", () => resolve(text));
  });
}

function startFakeLocalApi(): { server: HttpServer; state: { advertising: boolean; shutdownAllowed: boolean }; requests: string[] } {
  const state = { advertising: true, shutdownAllowed: true };
  const requests: string[] = [];
  const server = createHttpServer(async (req, res) => {
    const text = await body(req);
    requests.push(`${req.method} ${req.url}${text ? ` ${text}` : ""}`);
    if (req.method === "GET" && req.url === "/localapi/v0/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(status({ exitNodeOption: state.advertising, exitStatusOnline: false })));
    } else if (req.method === "PATCH" && req.url === "/localapi/v0/prefs") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    } else if (req.method === "POST" && req.url === "/localapi/v0/shutdown") {
      res.writeHead(state.shutdownAllowed ? 200 : 403);
      res.end(state.shutdownAllowed ? "" : "shutdown access denied by policy\n");
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  return { server, state, requests };
}

async function listen(server: Server | HttpServer, target: number | string = 0): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    if (typeof target === "string") server.listen(target, resolve);
    else server.listen(target, "127.0.0.1", resolve);
  });
  const address = server.address();
  return typeof address === "object" && address ? address.port : 0;
}

function close(server: Server | HttpServer): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function proxyGet(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connectNet({ host: "127.0.0.1", port });
    let output = "";
    const timer = setTimeout(() => { socket.destroy(); reject(new Error("proxy request timed out")); }, 10_000);
    socket.on("connect", () => socket.write("GET http://example.test/ HTTP/1.1\r\nHost: example.test\r\n\r\n"));
    socket.on("data", (chunk) => { output += chunk.toString("latin1"); });
    socket.on("error", (error) => { clearTimeout(timer); reject(error); });
    socket.on("close", () => { clearTimeout(timer); resolve(output); });
  });
}

describe("tailscaled localapi client", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const step of cleanup.splice(0)) await step(); });

  test("reads status, PATCHes the exit node pref and POSTs shutdown", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabric-ts-api-"));
    const api = startFakeLocalApi();
    await listen(api.server, join(dir, "tailscaled.sock"));
    cleanup.push(async () => { await close(api.server); await rm(dir, { recursive: true, force: true }); });
    const client = tailscaleLocalApi(join(dir, "tailscaled.sock"));
    expect(evaluateTailscaleExitStatus(await client.status())).toMatchObject({ ok: true });
    await client.setExitNode("");
    await client.setExitNode(EXIT_ID);
    await client.shutdown();
    expect(api.requests).toEqual([
      "GET /localapi/v0/status",
      `PATCH /localapi/v0/prefs {"ExitNodeIDSet":true,"ExitNodeID":""}`,
      `PATCH /localapi/v0/prefs {"ExitNodeIDSet":true,"ExitNodeID":"${EXIT_ID}"}`,
      "POST /localapi/v0/shutdown",
    ]);
    api.state.shutdownAllowed = false;
    await expect(client.shutdown()).rejects.toThrow(/HTTP 403: shutdown access denied by policy/);
    await expect(tailscaleLocalApi(join(dir, "missing.sock")).status()).rejects.toThrow();
  });
});

describe("egress IP probe", () => {
  const cleanup: (() => Promise<void>)[] = [];
  afterEach(async () => { for (const step of cleanup.splice(0)) await step(); });

  test("parses only a 200 response with an IP body", () => {
    expect(parseEchoResponse(Buffer.from("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\n\r\n46.128.142.71\n"))).toBe("46.128.142.71");
    expect(parseEchoResponse(Buffer.from("HTTP/1.0 200 OK\r\n\r\n2001:db8::1"))).toBe("2001:db8::1");
    expect(() => parseEchoResponse(Buffer.from("HTTP/1.1 503 Busy\r\n\r\n1.2.3.4"))).toThrow(/HTTP 503/);
    expect(() => parseEchoResponse(Buffer.from("HTTP/1.1 200 OK\r\n\r\n<html>blocked</html>"))).toThrow(/not an IP/);
    expect(() => parseEchoResponse(Buffer.from("HTTP/1.1 200 OK\r\n"))).toThrow(/incomplete/);
  });

  test("falls through to the next echo service and starts the next probe after a failed one", async () => {
    const hits: string[] = [];
    const echo = createHttpServer((req, res) => {
      hits.push(req.url ?? "");
      if (req.url === "/down") { res.writeHead(502); res.end(); return; }
      res.end(" 198.51.100.7\n");
    });
    const port = await listen(echo);
    cleanup.push(() => close(echo));
    const open = (host: string, p: number) => new Promise<{ socket: Socket }>((resolve, reject) => {
      const socket = connectNet({ host, port: p }, () => resolve({ socket }));
      socket.once("error", reject);
    });
    const probe = createEgressIpProbe(open, [`http://127.0.0.1:${port}/down`, `http://127.0.0.1:${port}/up`]);
    expect(await probe()).toBe(RESIDENTIAL_IP);
    expect(hits).toEqual(["/down", "/up"]);
  });

  test("a hanging upstream fails within one deadline across all services, and the next probe rotates", async () => {
    const opened: string[] = [];
    const accepted: Socket[] = [];
    const silent = createTcpServer((socket) => { accepted.push(socket); socket.on("error", () => undefined); });
    const port = await listen(silent);
    cleanup.push(() => { for (const socket of accepted) socket.destroy(); return close(silent); });
    const open = (host: string, p: number) => new Promise<{ socket: Socket }>((resolve) => {
      opened.push(`${host}:${p}`);
      const socket = connectNet({ host: "127.0.0.1", port }, () => resolve({ socket }));
    });
    const probe = createEgressIpProbe(open, ["http://a.test/", "http://b.test/"], 200);
    const started = Date.now();
    await expect(probe()).rejects.toThrow(/a\.test.*timed out/);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(opened).toEqual(["a.test:80"]);
    await expect(probe()).rejects.toThrow(/b\.test/);
    expect(opened).toEqual(["a.test:80", "b.test:80"]);
  });
});

describe("egress sidecar with a guarded residential listener", () => {
  test("probes through the listener's SOCKS exit, refuses leaks and stale paths, and re-selects through the localapi", async () => {
    const dir = await mkdtemp(join(tmpdir(), "fabric-ts-exit-"));
    const socketPath = join(dir, "tailscaled.sock");
    const api = startFakeLocalApi();
    await listen(api.server, socketPath);
    const exit = startFakeExit();
    const exitPort = await listen(exit.server);
    const echo = createHttpServer((_req, res) => res.end(HOST_IP));
    const echoPort = await listen(echo);
    const previousLocalMode = process.env.FABRIC_EGRESS_LOCAL_MODE;
    process.env.FABRIC_EGRESS_LOCAL_MODE = "1";
    let sidecar: Awaited<ReturnType<typeof startEgressSidecar>> | undefined;
    try {
      const config = parseEgressConfig({
        version: 1,
        listeners: [{
          id: "residential",
          port: await freePort(),
          bindHost: "127.0.0.1",
          mode: "proxy",
          upstreamUrls: [`socks5h://127.0.0.1:${exitPort}`],
          allowPrivateTargets: true,
          tailscaleExitGuard: { socketPath, cacheMs: 0, ipEchoUrls: [`http://127.0.0.1:${echoPort}/`] },
        }],
        policies: [{ ref: "egress_residential@1", defaultListenerId: "residential" }],
      });
      sidecar = await startEgressSidecar({
        config,
        pacPort: 0,
        pacHost: "127.0.0.1",
        bindHost: "127.0.0.1",
        exitMonitorTiming: { probeIntervalMs: 100, retryIntervalMs: 50, failuresBeforeReselect: 2, failuresBeforeRestart: 2, restartBackoffMs: 60_000 },
      });
      const listenerPort = sidecar.listeners[0]!.port;
      const health = async () => (await (await fetch(`http://127.0.0.1:${sidecar!.pacPort}/healthz`)).json()) as { exitGuards: Record<string, { verdict: { ok: boolean; exitIp?: string; reason?: string } | null }> };

      // ExitNodeStatus.Online is false in this fake (as on respond5 after the incident): still allowed.
      expect(await proxyGet(listenerPort)).toContain(`200 OK`);
      expect((await health()).exitGuards.residential?.verdict).toMatchObject({ ok: true, exitIp: RESIDENTIAL_IP });
      const exitHealth = (path: string) => fetch(`http://127.0.0.1:${sidecar!.pacPort}/healthz/exit/${path}`);
      expect((await exitHealth("residential")).status).toBe(200);
      expect((await exitHealth("direct")).status).toBe(404);

      expect(exit.tunnels.filter((host) => host === "example.test")).toHaveLength(1);

      // The peer stops advertising: refused before any upstream dial.
      api.state.advertising = false;
      expect(await proxyGet(listenerPort)).toContain("502 Bad Gateway");
      expect(exit.tunnels.filter((host) => host === "example.test")).toHaveLength(1);
      api.state.advertising = true;

      // The exit leaks the host IP: the next check refuses.
      exit.mode.value = "leak";
      await waitFor(async () => (await health()).exitGuards.residential?.verdict?.reason?.includes("server's own IP") === true);
      expect(await proxyGet(listenerPort)).toContain("502 Bad Gateway");
      expect((await exitHealth("residential")).status).toBe(503);

      // Then a stale SOCKS path: the watchdog re-selects the exit node, then restarts tailscaled.
      exit.mode.value = "reset";
      const writes = () => api.requests.filter((request) => !request.startsWith("GET"));
      await waitFor(() => writes().length >= 3);
      expect(writes()).toEqual([
        `PATCH /localapi/v0/prefs {"ExitNodeIDSet":true,"ExitNodeID":""}`,
        `PATCH /localapi/v0/prefs {"ExitNodeIDSet":true,"ExitNodeID":"${EXIT_ID}"}`,
        "POST /localapi/v0/shutdown",
      ]);
      expect(exit.tunnels.filter((host) => host === "example.test")).toHaveLength(1);

      exit.mode.value = "residential";
      await waitFor(async () => (await health()).exitGuards.residential?.verdict?.ok === true, 15_000);
      expect(await proxyGet(listenerPort)).toContain("200 OK");
    } finally {
      if (previousLocalMode === undefined) delete process.env.FABRIC_EGRESS_LOCAL_MODE;
      else process.env.FABRIC_EGRESS_LOCAL_MODE = previousLocalMode;
      await sidecar?.close();
      await close(exit.server);
      await close(echo);
      await close(api.server);
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("rejects a guard combined with direct fallback or non-http echo URLs", () => {
    const listener = { id: "residential", port: 11_004, mode: "proxy", upstreamUrls: ["socks5h://exit:1055"] };
    const parse = (extra: Record<string, unknown>) => () => parseEgressConfig({ version: 1, listeners: [{ ...listener, ...extra }], policies: [{ ref: "egress_residential@1", defaultListenerId: "residential" }] });
    expect(parse({ tailscaleExitGuard: { socketPath: "/run/tailscale/tailscaled.sock" } })).not.toThrow();
    expect(parse({ fallbackToDirect: true, tailscaleExitGuard: { socketPath: "/run/tailscale/tailscaled.sock" } })).toThrow(/fallbackToDirect/);
    expect(parse({ tailscaleExitGuard: { socketPath: "/run/tailscale/tailscaled.sock", ipEchoUrls: ["https://api.ipify.org/"] } })).toThrow(/plain http/);
    expect(parse({ tailscaleExitGuard: { socketPath: "/run/tailscale/tailscaled.sock", ipEchoUrls: [] } })).toThrow(/one to eight/);
    expect(parse({ tailscaleExitGuard: { socketPath: "/tmp/tailscaled.sock" } })).toThrow(/under \/run/);
  });
});

async function freePort(): Promise<number> {
  const probe = createTcpServer();
  const port = await listen(probe);
  await close(probe);
  return port;
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await condition())) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await Bun.sleep(50);
  }
}
