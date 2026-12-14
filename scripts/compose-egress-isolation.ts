/**
 * The SOCKS exits behind the egress sidecar (Tor, a Tailscale residential exit, any service an
 * egress listener names as its upstream) must be reachable by the sidecar alone. A leased browser
 * that can dial an exit directly skips the sidecar's policy, PAC and fail-closed guards; with a
 * userspace Tailscale exit that even leaks the host's own IP.
 *
 * Works on a Compose model as written (`compose.yml`, parsed YAML) and as rendered
 * (`docker compose config --format json`): services, their `networks` (list or map) and
 * `network_mode`, and their published `ports`.
 */
import type { EgressSidecarConfig } from "../apps/egress-sidecar/src/config";

type ComposeService = {
  networks?: unknown;
  network_mode?: unknown;
  ports?: unknown;
};

export interface EgressIsolationInput {
  readonly services: Record<string, ComposeService | undefined>;
  /** The Compose service of the egress sidecar. */
  readonly sidecarService: string;
  /** Compose network keys every leased browser joins (`browserContainerNetworks`). */
  readonly leaseNetworks: readonly string[];
  /** Hostnames of the sidecar's upstreams (`egressExitHosts`); those that are services are exits. */
  readonly exitHosts: readonly string[];
  /**
   * Networks a deployment deliberately shares an exit on (exit service → network keys), e.g. a
   * consumer's overlay whose app sends a few lookups through it. Services there may reach the exit;
   * a network leased browsers join never may, declared or not.
   */
  readonly exposedNetworks?: Readonly<Record<string, readonly string[]>>;
}

/** Hostnames the sidecar dials as upstreams: listener upstream URLs and Tor control hosts. */
export function egressExitHosts(config: EgressSidecarConfig): string[] {
  const hosts = new Set<string>();
  for (const listener of config.listeners) {
    for (const url of listener.upstreamUrls ?? []) {
      try { hosts.add(new URL(url).hostname); } catch { /* the sidecar's own parser rejects it */ }
    }
    if (listener.torControl) hosts.add(listener.torControl.host);
  }
  return [...hosts];
}

function declaredNetworks(service: ComposeService): string[] {
  const { networks } = service;
  if (Array.isArray(networks)) return networks.map(String);
  if (networks && typeof networks === "object") return Object.keys(networks);
  return ["default"];
}

/** The networks a service's traffic can use; `network_mode: service:<name>` shares that service's namespace. */
function serviceNetworks(services: EgressIsolationInput["services"], name: string, seen = new Set<string>()): string[] {
  const service = services[name];
  if (!service || seen.has(name)) return [];
  seen.add(name);
  const mode = typeof service.network_mode === "string" ? service.network_mode : undefined;
  if (mode === undefined) return declaredNetworks(service);
  if (mode.startsWith("service:")) return serviceNetworks(services, mode.slice("service:".length), seen);
  // none / host / bridge / container:<id>: not on any of the project's networks.
  return mode === "none" ? [] : [`network_mode:${mode}`];
}

/** One human-readable violation per way a non-sidecar service could reach an exit. */
export function egressIsolationViolations(input: EgressIsolationInput): string[] {
  const { services, sidecarService, leaseNetworks } = input;
  const exits = input.exitHosts.filter((host) => services[host] !== undefined).sort();
  const allowed = new Set([sidecarService, ...exits]);
  const networksOf = new Map(Object.keys(services).map((name) => [name, serviceNetworks(services, name)]));
  const sidecarNetworks = new Set(networksOf.get(sidecarService) ?? []);
  const violations: string[] = [];
  for (const exit of exits) {
    const networks = networksOf.get(exit) ?? [];
    for (const network of networks) {
      if (leaseNetworks.includes(network)) violations.push(`${exit} joins ${network}, a network leased browsers join: they can dial it past ${sidecarService}`);
      if (network.startsWith("network_mode:")) violations.push(`${exit} uses ${network.slice("network_mode:".length)} networking instead of a network shared only with ${sidecarService}`);
      if (input.exposedNetworks?.[exit]?.includes(network)) continue;
      for (const [other, otherNetworks] of networksOf) {
        if (!allowed.has(other) && otherNetworks.includes(network)) violations.push(`${exit} shares ${network} with ${other}; only ${sidecarService} may reach it`);
      }
    }
    if (!networks.some((network) => sidecarNetworks.has(network))) violations.push(`${sidecarService} shares no network with ${exit}`);
    const ports = services[exit]?.ports;
    if (Array.isArray(ports) && ports.length > 0) violations.push(`${exit} publishes ports on the host`);
  }
  return violations;
}
