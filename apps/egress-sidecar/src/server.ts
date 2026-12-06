import { createServer } from "node:http";
import { FabricError } from "@browser-fabric/contracts";
import { loadEgressConfig, loadListenerEndpoints, type EgressListenerConfig, type EgressPacPolicy, type EgressProxyEndpoint, type EgressSidecarConfig, type PacRule } from "./config";
import { startProxyListener, type ProxyListener } from "./proxy";
import { createTailscaleExitMonitor, type ExitMonitorTiming, type TailscaleExitMonitor } from "./tailscale-exit";
import { TorGeoController } from "./tor-geo";

const PAC_PORT = Number(process.env.FABRIC_EGRESS_PAC_PORT ?? 8080);
const PAC_HOST = process.env.FABRIC_EGRESS_PAC_HOST?.trim() || "fabric-egress-sidecar";
const PAC_BIND_HOST = process.env.FABRIC_EGRESS_BIND_HOST?.trim() || "0.0.0.0";

function escapePac(value: string): string {
  return JSON.stringify(value);
}

function matcher(rule: PacRule): string {
  const terms: string[] = [];
  for (const suffix of rule.hostnameSuffixes ?? []) {
    const normalized = suffix.toLowerCase().replace(/^\./, "");
    terms.push(`(host === ${escapePac(normalized)} || dnsDomainIs(host, ${escapePac(`.${normalized}`)}))`);
  }
  for (const extension of rule.pathExtensions ?? []) {
    const normalized = extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
    terms.push(`shExpMatch(url.toLowerCase(), ${escapePac(`*${normalized}*`)})`);
  }
  for (const fragment of rule.pathContains ?? []) terms.push(`url.toLowerCase().indexOf(${escapePac(fragment.toLowerCase())}) !== -1`);
  return terms.length ? terms.join(" || ") : "false";
}

function proxyFor(policy: EgressPacPolicy, listenerId: string, listenerPorts: ReadonlyMap<string, number>, pacHost: string, includeFallback = false): string {
  const primaryPort = listenerPorts.get(listenerId);
  if (!primaryPort) throw new FabricError("validation_failed", `policy ${policy.ref} has no listener port`, 400);
  // No `DIRECT` fallback: browser containers have no external overlay attachment and a listener
  // outage must fail closed rather than silently bypass policy/credentials. An explicitly reviewed
  // direct-egress listener is still a proxy hop owned by Fabric and therefore appears as PROXY.
  const ports = [primaryPort, ...(includeFallback ? policy.fallbackListenerIds ?? [] : []).map((fallback) => {
    const port = listenerPorts.get(fallback);
    if (!port) throw new FabricError("validation_failed", `policy ${policy.ref} has an unknown fallback listener`, 400);
    return port;
  })];
  return ports.map((port) => `PROXY ${pacHost}:${port}`).join("; ");
}

export function pac(policy: EgressPacPolicy, listenerPorts: ReadonlyMap<string, number>, pacHost = PAC_HOST): string {
  const rules = (policy.rules ?? []).map((rule) => {
    // A rule is an explicit direct exception (for example static assets). It must not
    // inherit the policy's proxy fallback list: a failed direct asset is deliberately not retried
    // through a paid/account proxy.
    return `  if (${matcher(rule)}) return ${escapePac(proxyFor(policy, rule.listenerId, listenerPorts, pacHost))};`;
  }).join("\n");
  return [
    "// Browser Fabric immutable egress policy PAC. Generated inside the sidecar.",
    "function FindProxyForURL(url, host) {",
    "  host = host.toLowerCase();",
    rules,
    `  return ${escapePac(proxyFor(policy, policy.defaultListenerId, listenerPorts, pacHost, true))};`,
    "}",
    "",
  ].join("\n");
}

function contentType(pathname: string): string {
  return pathname.startsWith("/pac/") ? "application/x-ns-proxy-autoconfig; charset=utf-8" : "application/json; charset=utf-8";
}

export interface EgressSidecarHandle {
  readonly pacHost: string;
  readonly pacPort: number;
  readonly pacBaseUrl: string;
  readonly listeners: readonly ProxyListener[];
  close(): Promise<void>;
}

export interface StartEgressSidecarOptions {
  config: EgressSidecarConfig;
  /** Port zero is allowed only by the local test harness. Production config uses 8080. */
  pacPort?: number;
  pacHost?: string;
  bindHost?: "0.0.0.0" | "127.0.0.1";
  /** Probe-loop timing of Tailscale exit guards; only the local test harness shortens it. */
  exitMonitorTiming?: Partial<ExitMonitorTiming>;
}

function exitGuardState(monitor: TailscaleExitMonitor): { verdict: TailscaleExitMonitor["verdict"] | null; episode: TailscaleExitMonitor["episode"] | null } {
  return { verdict: monitor.verdict ?? null, episode: monitor.episode ?? null };
}

function validatePacHost(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.-]{0,252}$/.test(value) || value.includes("..")) throw new Error("Fabric egress PAC host is invalid");
  return value;
}

/**
 * Start the policy listener set plus its PAC endpoint. This is exported so the browser integration
 * test exercises the exact sidecar that production packages, rather than a parallel mock proxy.
 */
export async function startEgressSidecar(options: StartEgressSidecarOptions): Promise<EgressSidecarHandle> {
  const configuredPort = options.pacPort ?? 8080;
  if (!Number.isInteger(configuredPort) || configuredPort < 0 || configuredPort > 65_535 || configuredPort !== 0 && configuredPort < 1_024) throw new Error("Fabric egress PAC port is outside safe bounds");
  const pacHost = validatePacHost(options.pacHost ?? "fabric-egress-sidecar");
  const bindHost = options.bindHost ?? "0.0.0.0";
  if (bindHost !== "0.0.0.0" && bindHost !== "127.0.0.1") throw new Error("Fabric egress bind host must be 0.0.0.0 or 127.0.0.1");
  const config = options.config;
  const listenerPorts = new Map(config.listeners.map((listener) => [listener.id, listener.port]));
  const listenerConfigs = new Map<string, EgressListenerConfig>(config.listeners.map((listener) => [listener.id, listener]));
  const listenerEndpoints = new Map<string, readonly EgressProxyEndpoint[]>();
  const torControllers = new Map<string, TorGeoController>();
  const exitMonitors = new Map<string, TailscaleExitMonitor>();
  const listeners = await Promise.all(config.listeners.map(async (listener) => {
    const endpoints = await loadListenerEndpoints(listener);
    listenerEndpoints.set(listener.id, endpoints);
    if (listener.torControl) torControllers.set(listener.id, new TorGeoController(listener.torControl));
    if (!listener.tailscaleExitGuard) return startProxyListener(listener, endpoints);
    const monitor = createTailscaleExitMonitor(listener, listener.tailscaleExitGuard, endpoints, options.exitMonitorTiming);
    exitMonitors.set(listener.id, monitor);
    return startProxyListener(listener, endpoints, { beforeConnect: () => monitor.assertReady() });
  }));
  const closeExitMonitors = () => { for (const monitor of exitMonitors.values()) monitor.close(); };
  try {
    await Promise.all(listeners.map((listener) => listener.ready()));
  } catch (error) {
    closeExitMonitors();
    await Promise.all(listeners.map((listener) => listener.close().catch(() => undefined)));
    await Promise.all([...torControllers.values()].map((controller) => controller.close().catch(() => undefined)));
    throw error;
  }
  for (const monitor of exitMonitors.values()) monitor.start();
  const policyConfigs = new Map(config.policies.map((policy) => [policy.ref, policy]));
  const policies = new Map(config.policies.map((policy) => [policy.ref, pac(policy, listenerPorts, pacHost)]));
  const countryListeners = new Map<string, Promise<ProxyListener>>();
  const MAX_COUNTRY_LISTENERS = 64;

  const ensureCountryListener = async (listenerId: string, country: string): Promise<ProxyListener> => {
    const key = `${listenerId}:${country}`;
    const existing = countryListeners.get(key);
    if (existing) return existing;
    const base = listenerConfigs.get(listenerId);
    const controller = torControllers.get(listenerId);
    const endpoints = listenerEndpoints.get(listenerId) ?? [];
    if (!base || !controller) {
      throw new FabricError("validation_failed", `listener ${listenerId} does not support country-pinned Tor exits`, 400);
    }
    if (countryListeners.size >= MAX_COUNTRY_LISTENERS) {
      const oldestKey = countryListeners.keys().next().value;
      if (oldestKey) {
        const oldest = countryListeners.get(oldestKey);
        countryListeners.delete(oldestKey);
        void oldest?.then((item) => item.close().catch(() => undefined));
      }
    }
    const started = (async () => {
      const countryListener = startProxyListener(
        { ...base, id: `${base.id}-${country.toLowerCase()}`, port: 0, bindHost: base.bindHost ?? bindHost },
        endpoints,
        {
          onSocks5Connect: async (socket) => {
            if (!socket.localPort) throw new FabricError("worker_unavailable", "SOCKS5 socket has no local port", 502);
            return controller.bindSocketToCountry(socket.localPort, country);
          },
        },
      );
      await countryListener.ready();
      return countryListener;
    })();
    countryListeners.set(key, started);
    try {
      return await started;
    } catch (error) {
      countryListeners.delete(key);
      throw error;
    }
  };

  const http = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", `http://${pacHost}:${configuredPort || 80}`);
      if (request.method === "GET" && url.pathname === "/healthz") {
        response.writeHead(200, { "content-type": contentType(url.pathname), "cache-control": "no-store" });
        const exitGuards = Object.fromEntries([...exitMonitors].map(([id, monitor]) => [id, exitGuardState(monitor)]));
        response.end(JSON.stringify({ status: "ok", listeners: listeners.map((listener) => listener.listener.id), policies: [...policies.keys()], exitGuards }));
        return;
      }
      // The guarded exit's own container healthcheck: 200 only while the probe verdict passes.
      const exitMonitor = request.method === "GET" && url.pathname.startsWith("/healthz/exit/") ? exitMonitors.get(url.pathname.slice("/healthz/exit/".length)) : undefined;
      if (exitMonitor) {
        response.writeHead(exitMonitor.verdict?.ok ? 200 : 503, { "content-type": contentType(url.pathname), "cache-control": "no-store" });
        response.end(JSON.stringify(exitGuardState(exitMonitor)));
        return;
      }
      if (request.method === "GET" && url.pathname.startsWith("/pac/")) {
        let ref: string;
        try { ref = decodeURIComponent(url.pathname.slice("/pac/".length)); } catch { ref = ""; }
        const countryParam = url.searchParams.get("country");
        if (countryParam !== null) {
          const country = countryParam.trim().toUpperCase();
          const policy = policyConfigs.get(ref);
          if (!/^[A-Z]{2}$/.test(country) || !policy || !torControllers.has(policy.defaultListenerId)) {
            response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
            response.end("not found");
            return;
          }
          try {
            const dynamic = await ensureCountryListener(policy.defaultListenerId, country);
            const ports = new Map(listenerPorts);
            ports.set(policy.defaultListenerId, dynamic.port);
            const script = pac({ ...policy, fallbackListenerIds: undefined }, ports, pacHost);
            response.writeHead(200, { "content-type": contentType(url.pathname), "cache-control": "no-store, max-age=0" });
            response.end(script);
            return;
          } catch {
            response.writeHead(503, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
            response.end("unavailable");
            return;
          }
        }
        const script = policies.get(ref);
        if (!script) {
          response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
          response.end("not found");
          return;
        }
        response.writeHead(200, { "content-type": contentType(url.pathname), "cache-control": "no-store, max-age=0" });
        response.end(script);
        return;
      }
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
      response.end("not found");
    })();
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(configuredPort, bindHost, () => { http.removeListener("error", reject); resolve(); });
  });
  const address = http.address();
  if (!address || typeof address === "string") {
    closeExitMonitors();
    await Promise.all(listeners.map((listener) => listener.close().catch(() => undefined)));
    await Promise.all([...torControllers.values()].map((controller) => controller.close().catch(() => undefined)));
    await new Promise<void>((resolve) => http.close(() => resolve()));
    throw new Error("Fabric egress PAC did not bind a TCP port");
  }
  const pacPort = address.port;
  return {
    pacHost,
    pacPort,
    pacBaseUrl: `http://${pacHost}:${pacPort}`,
    listeners,
    close: async () => {
      closeExitMonitors();
      const dynamic = await Promise.all([...countryListeners.values()].map((entry) => entry.catch(() => undefined)));
      await Promise.all([
        ...listeners.map((listener) => listener.close().catch(() => undefined)),
        ...dynamic.filter((item): item is ProxyListener => Boolean(item)).map((item) => item.close().catch(() => undefined)),
        ...[...torControllers.values()].map((controller) => controller.close().catch(() => undefined)),
      ]);
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

async function main(): Promise<void> {
  if (!Number.isInteger(PAC_PORT) || PAC_PORT < 1_024 || PAC_PORT > 65_535) throw new Error("FABRIC_EGRESS_PAC_PORT is outside safe bounds");
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(PAC_HOST)) throw new Error("FABRIC_EGRESS_PAC_HOST must be a safe internal DNS name");
  if (PAC_BIND_HOST !== "0.0.0.0" && PAC_BIND_HOST !== "127.0.0.1") throw new Error("FABRIC_EGRESS_BIND_HOST must be 0.0.0.0 or 127.0.0.1");
  const configPath = process.env.FABRIC_EGRESS_CONFIG ?? "/etc/browser-fabric/egress-sidecar.json";
  const config = await loadEgressConfig(configPath);
  const sidecar = await startEgressSidecar({ config, pacPort: PAC_PORT, pacHost: PAC_HOST, bindHost: PAC_BIND_HOST });
  console.info(JSON.stringify({ event: "fabric.egress.started", pacPort: sidecar.pacPort, listeners: sidecar.listeners.map((listener) => listener.listener.id), policies: config.policies.map((policy) => policy.ref) }));
  const shutdown = async () => {
    await sidecar.close();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

if (import.meta.main) await main();
