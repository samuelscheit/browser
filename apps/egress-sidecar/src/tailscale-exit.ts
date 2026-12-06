import { FabricError } from "@browser-fabric/contracts";
import type { EgressListenerConfig, EgressProxyEndpoint } from "./config";
import { DEFAULT_IP_ECHO_URLS, createEgressIpProbe } from "./egress-ip-probe";
import { connectSocket, dialViaListener } from "./proxy";
import { tailscaleLocalApi, type TailscaleLocalApi } from "./tailscale-localapi";

export interface TailscaleExitGuardConfig {
  readonly socketPath: string;
  /** How long a passing localapi status read covers new connections (default 5s). */
  readonly cacheMs?: number;
  /** Plain-http IPv4 echo services for the egress probes (default {@link DEFAULT_IP_ECHO_URLS}). */
  readonly ipEchoUrls?: readonly string[];
}

interface TailscalePeerStatus {
  readonly ID?: unknown;
  readonly HostName?: unknown;
  readonly ExitNode?: unknown;
  readonly ExitNodeOption?: unknown;
}

interface TailscaleStatusPayload {
  readonly BackendState?: unknown;
  readonly ExitNodeStatus?: { readonly ID?: unknown } | null;
  readonly Peer?: Record<string, TailscalePeerStatus> | null;
}

/**
 * `healable`: whether re-selecting the exit node or restarting tailscaled can fix it. Not when
 * tailscaled is unreachable (Docker restarts it), needs a human login, or the check itself cannot
 * be made.
 */
export type TailscaleExitCheck =
  | { readonly ok: true; readonly exitNodeId: string; readonly hostName?: string }
  | { readonly ok: false; readonly reason: string; readonly healable: boolean; readonly exitNodeId?: string };

function failed(reason: string, healable: boolean, exitNodeId?: string): TailscaleExitCheck {
  return { ok: false, reason, healable, ...(exitNodeId ? { exitNodeId } : {}) };
}

/**
 * The flag half of the guard, read from `/localapi/v0/status`. It requires the selected exit node
 * to be in the peer table, active as exit node and advertising itself as one: with
 * `TS_USERSPACE=true`, tailscaled dials the host's own IP once the selected peer stops advertising
 * (`ExitNodeOption: false`). It deliberately ignores `Online` (`ExitNodeStatus.Online`, the peer's
 * `Online`): that reflects only the peer's control-plane connection and stays false while traffic
 * flows (tailscale/tailscale#16245). Reachability is the probe's job.
 */
export function evaluateTailscaleExitStatus(raw: unknown): TailscaleExitCheck {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return failed("Tailscale status response is invalid", false);
  const status = raw as TailscaleStatusPayload;
  if (status.BackendState !== "Running") {
    const state = String(status.BackendState ?? "unknown");
    // NeedsLogin / NeedsMachineAuth / NoState need a human; a backend stuck Starting or Stopped
    // is what a tailscaled restart resets.
    return failed(`Tailscale backend is not running (${state})`, state === "Starting" || state === "Stopped");
  }
  const exitStatus = status.ExitNodeStatus;
  if (!exitStatus || typeof exitStatus !== "object" || typeof exitStatus.ID !== "string" || !exitStatus.ID) {
    return failed("Tailscale has no active exit node configured", true);
  }
  const exitNodeId = exitStatus.ID;
  const peers = status.Peer && typeof status.Peer === "object" ? Object.values(status.Peer) : [];
  const peer = peers.find((candidate) => candidate && typeof candidate === "object" && candidate.ID === exitNodeId);
  if (!peer) return failed(`Tailscale exit node ${exitNodeId} is absent from peer table`, true, exitNodeId);
  const hostName = typeof peer.HostName === "string" && peer.HostName ? peer.HostName : undefined;
  const label = hostName ?? exitNodeId;
  if (peer.ExitNode !== true) return failed(`Tailscale peer ${label} is not active as exit node`, true, exitNodeId);
  if (peer.ExitNodeOption !== true) return failed(`Tailscale exit node ${label} is not advertising as an exit node`, true, exitNodeId);
  return { ok: true, exitNodeId, ...(hostName ? { hostName } : {}) };
}

export interface ExitMonitorTiming {
  /** Probe period while healthy. */
  readonly probeIntervalMs: number;
  /** Probe period while failing: detection and healing steps run on it. */
  readonly retryIntervalMs: number;
  /** A passing verdict older than this is re-checked before a connection uses it. */
  readonly verdictMaxAgeMs: number;
  /** How long a passing status read covers new connections. */
  readonly statusCacheMs: number;
  /** Consecutive healable failures before the exit node is re-selected. */
  readonly failuresBeforeReselect: number;
  /** Further healable failures after a re-select before tailscaled is restarted. */
  readonly failuresBeforeRestart: number;
  /** Wait after the first restart of an outage before the next round; doubles per restart. */
  readonly restartBackoffMs: number;
  readonly restartBackoffMaxMs: number;
  /** The server's own egress IP is re-read at least this often (and whenever the exit IP changes). */
  readonly hostIpTtlMs: number;
}

export const DEFAULT_EXIT_MONITOR_TIMING: ExitMonitorTiming = {
  probeIntervalMs: 15_000,
  retryIntervalMs: 5_000,
  verdictMaxAgeMs: 45_000,
  statusCacheMs: 5_000,
  failuresBeforeReselect: 2,
  failuresBeforeRestart: 2,
  restartBackoffMs: 60_000,
  restartBackoffMaxMs: 15 * 60_000,
  hostIpTtlMs: 10 * 60_000,
};

export type HealAction = "reselect" | "restart";

/** One outage, from the first failed check to the next passing one. */
export interface HealEpisode {
  /** Healable failures since the last action (or the start of the outage). */
  readonly failuresSinceAction: number;
  readonly lastAction?: { readonly kind: HealAction; readonly at: number };
  readonly restarts: number;
}

/**
 * The watchdog's escalation ladder. A round re-selects the exit node (it reset the stale SOCKS
 * data path in the 2026-12-06 incident) and, if the probe still fails, restarts tailscaled (what
 * fixes a stalled reconnect after the exit node wakes from sleep, tailscale/tailscale#21842).
 * Rounds repeat with an exponential backoff, so an exit node that is really off (a sleeping Mac)
 * costs one restart per {@link ExitMonitorTiming.restartBackoffMaxMs}, not one per minute.
 */
export function nextHealAction(episode: HealEpisode, now: number, timing: ExitMonitorTiming, canReselect: boolean): HealAction | undefined {
  const last = episode.lastAction;
  if (last?.kind === "reselect") return episode.failuresSinceAction >= timing.failuresBeforeRestart ? "restart" : undefined;
  if (last?.kind === "restart") {
    const backoff = Math.min(timing.restartBackoffMs * 2 ** Math.max(0, episode.restarts - 1), timing.restartBackoffMaxMs);
    if (now - last.at < backoff) return undefined;
  }
  if (episode.failuresSinceAction < timing.failuresBeforeReselect) return undefined;
  return canReselect ? "reselect" : "restart";
}

export type ExitVerdict =
  | { readonly ok: true; readonly at: number; readonly exitIp: string; readonly exitNodeId: string }
  | { readonly ok: false; readonly at: number; readonly reason: string; readonly healable: boolean };

export interface TailscaleExitMonitorOptions {
  readonly label: string;
  readonly localApi: TailscaleLocalApi;
  /** The public IP seen through the exit (the listener's upstream). */
  readonly probeExitIp: () => Promise<string>;
  /** The server's own public IP (direct egress), the address a leak would show. */
  readonly probeHostIp: () => Promise<string>;
  readonly timing?: Partial<ExitMonitorTiming>;
  readonly now?: () => number;
  readonly log?: (event: Record<string, unknown>) => void;
}

const MAX_HOST_IPS = 8;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function unavailable(reason: string): FabricError {
  return new FabricError("worker_unavailable", `residential exit unavailable: ${reason}`, 502);
}

/**
 * Fail-closed guard and self-healing watchdog for a userspace Tailscale exit behind a SOCKS5
 * listener.
 *
 * Truth is a probe: an IP echo fetched through the listener's upstream must answer with an address
 * that is not the server's own. A connection is allowed only while the latest probe passed (and is
 * at most `verdictMaxAgeMs` old) AND a status read at most `statusCacheMs` old shows the exit node
 * selected and advertising, so a peer that stops advertising is refused within seconds even
 * between probes.
 *
 * On healable failures it walks {@link nextHealAction}: re-select the exit node through the
 * localapi, then make tailscaled exit so the container restart policy restarts it.
 */
export class TailscaleExitMonitor {
  readonly #options: TailscaleExitMonitorOptions;
  readonly #timing: ExitMonitorTiming;
  readonly #now: () => number;
  readonly #log: (event: Record<string, unknown>) => void;
  #verdict: ExitVerdict | undefined;
  #statusOkAt = 0;
  #statusRead: Promise<void> | undefined;
  #check: Promise<ExitVerdict> | undefined;
  #episode: HealEpisode | undefined;
  #lastExitNodeId: string | undefined;
  #hostIps: string[] = [];
  #hostIpAt = 0;
  #lastExitIp: string | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  public constructor(options: TailscaleExitMonitorOptions) {
    this.#options = options;
    this.#timing = { ...DEFAULT_EXIT_MONITOR_TIMING, ...options.timing };
    this.#now = options.now ?? Date.now;
    this.#log = options.log ?? ((event) => console.info(JSON.stringify(event)));
  }

  /** Start the probe loop: one check now, then every probe (or retry) interval. */
  public start(): void {
    this.#schedule(0);
  }

  public close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
  }

  public get verdict(): ExitVerdict | undefined {
    return this.#verdict;
  }

  public get episode(): HealEpisode | undefined {
    return this.#episode;
  }

  /** The `beforeConnect` hook of the guarded listener. Throws a 502 FabricError to refuse. */
  public async assertReady(): Promise<void> {
    let verdict = this.#verdict;
    if (!verdict || (verdict.ok && this.#now() - verdict.at > this.#timing.verdictMaxAgeMs)) verdict = await this.check();
    if (!verdict.ok) throw unavailable(verdict.reason);
    if (this.#now() - this.#statusOkAt >= this.#timing.statusCacheMs) {
      this.#statusRead ??= this.#readStatus().finally(() => { this.#statusRead = undefined; });
      await this.#statusRead;
    }
    const current = this.#verdict;
    if (!current?.ok) throw unavailable(current?.reason ?? "not checked");
  }

  /** Run one check (coalesced with a running one): status, probes, verdict, and a healing step. */
  public check(): Promise<ExitVerdict> {
    this.#check ??= this.#runCheck().finally(() => { this.#check = undefined; });
    return this.#check;
  }

  #schedule(delayMs: number): void {
    if (this.#closed) return;
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      void this.check().then(
        (verdict) => this.#schedule(verdict.ok ? this.#timing.probeIntervalMs : this.#timing.retryIntervalMs),
        () => this.#schedule(this.#timing.retryIntervalMs),
      );
    }, delayMs);
    this.#timer.unref?.();
  }

  /** The per-connection fast path: refuse at once when the flags turn bad between probes. */
  async #readStatus(): Promise<void> {
    let check: TailscaleExitCheck;
    try {
      check = evaluateTailscaleExitStatus(await this.#options.localApi.status());
    } catch (error) {
      check = failed(`Tailscale localapi unreachable: ${message(error)}`, false);
    }
    if (check.ok) {
      this.#statusOkAt = this.#now();
      return;
    }
    this.#statusOkAt = 0;
    // Refuse at once; the check scheduled now counts the failure toward healing.
    this.#record({ ok: false, at: this.#now(), reason: check.reason, healable: check.healable }, false);
    this.#schedule(0);
  }

  async #runCheck(): Promise<ExitVerdict> {
    let check: TailscaleExitCheck;
    try {
      check = evaluateTailscaleExitStatus(await this.#options.localApi.status());
    } catch (error) {
      check = failed(`Tailscale localapi unreachable: ${message(error)}`, false);
    }
    if (check.ok) {
      this.#lastExitNodeId = check.exitNodeId;
      this.#statusOkAt = this.#now();
    } else {
      this.#statusOkAt = 0;
      if (check.exitNodeId) this.#lastExitNodeId = check.exitNodeId;
    }
    const verdict = check.ok
      ? await this.#probe(check.exitNodeId)
      : { ok: false as const, at: this.#now(), reason: check.reason, healable: check.healable };
    this.#record(verdict);
    if (!verdict.ok) await this.#heal(verdict);
    return verdict;
  }

  async #probe(exitNodeId: string): Promise<ExitVerdict> {
    let exitIp: string;
    try {
      exitIp = await this.#options.probeExitIp();
    } catch (error) {
      return { ok: false, at: this.#now(), reason: `probe through the exit failed: ${message(error)}`, healable: true };
    }
    // A leak changes the exit IP to the host's, so a changed exit IP always re-reads the host IP.
    if (!this.#hostIps.length || exitIp !== this.#lastExitIp || this.#now() - this.#hostIpAt >= this.#timing.hostIpTtlMs) {
      try {
        const hostIp = await this.#options.probeHostIp();
        this.#hostIps = [hostIp, ...this.#hostIps.filter((ip) => ip !== hostIp)].slice(0, MAX_HOST_IPS);
        this.#hostIpAt = this.#now();
      } catch (error) {
        if (!this.#hostIps.length) {
          return { ok: false, at: this.#now(), reason: `cannot learn the server's own IP to rule out a leak: ${message(error)}`, healable: false };
        }
      }
    }
    if (this.#hostIps.includes(exitIp)) {
      return { ok: false, at: this.#now(), reason: `traffic through the exit leaves from the server's own IP ${exitIp}`, healable: true };
    }
    this.#lastExitIp = exitIp;
    return { ok: true, at: this.#now(), exitIp, exitNodeId };
  }

  #record(verdict: ExitVerdict, countsTowardHealing = true): void {
    const previous = this.#verdict;
    this.#verdict = verdict;
    if (verdict.ok) {
      const episode = this.#episode;
      this.#episode = undefined;
      if (!previous?.ok || previous.exitIp !== verdict.exitIp) {
        this.#log({ event: "fabric.egress.exit_guard.healthy", listener: this.#options.label, exitIp: verdict.exitIp, exitNodeId: verdict.exitNodeId, ...(episode?.lastAction ? { healedBy: episode.lastAction.kind, restarts: episode.restarts } : {}) });
      }
      return;
    }
    const episode = this.#episode ?? { failuresSinceAction: 0, restarts: 0 };
    this.#episode = verdict.healable && countsTowardHealing ? { ...episode, failuresSinceAction: episode.failuresSinceAction + 1 } : episode;
    if (previous?.ok !== false || previous.reason !== verdict.reason) {
      this.#log({ event: "fabric.egress.exit_guard.failing", listener: this.#options.label, reason: verdict.reason, healable: verdict.healable });
    }
  }

  async #heal(verdict: Extract<ExitVerdict, { ok: false }>): Promise<void> {
    const episode = this.#episode;
    if (!verdict.healable || !episode) return;
    const exitNodeId = this.#lastExitNodeId;
    const action = nextHealAction(episode, this.#now(), this.#timing, exitNodeId !== undefined);
    if (!action) return;
    let error: unknown;
    try {
      if (action === "reselect") {
        // Clearing first is what makes tailscaled rebuild the exit route; re-setting the same ID
        // is a no-op. Connections are refused meanwhile: the verdict is already failing.
        try {
          await this.#options.localApi.setExitNode("");
        } finally {
          await this.#options.localApi.setExitNode(exitNodeId!);
        }
      } else {
        await this.#options.localApi.shutdown();
      }
    } catch (caught) {
      error = caught;
    }
    // A failed action still counts: the next round comes after the backoff, not on the next tick.
    this.#episode = {
      failuresSinceAction: 0,
      lastAction: { kind: action, at: this.#now() },
      restarts: episode.restarts + (action === "restart" ? 1 : 0),
    };
    this.#log({
      event: "fabric.egress.exit_guard.heal",
      listener: this.#options.label,
      action,
      ...(action === "reselect" ? { exitNodeId } : {}),
      reason: verdict.reason,
      ok: error === undefined,
      ...(error === undefined ? {} : { error: message(error) }),
    });
  }
}

/** The production wiring: localapi over the configured socket, probes through the listener and direct. */
export function createTailscaleExitMonitor(
  listener: EgressListenerConfig,
  guard: TailscaleExitGuardConfig,
  endpoints: readonly EgressProxyEndpoint[],
  timing?: Partial<ExitMonitorTiming>,
): TailscaleExitMonitor {
  const urls = guard.ipEchoUrls ?? DEFAULT_IP_ECHO_URLS;
  return new TailscaleExitMonitor({
    label: listener.id,
    localApi: tailscaleLocalApi(guard.socketPath),
    probeExitIp: createEgressIpProbe((host, port) => dialViaListener(listener, endpoints, host, port), urls),
    probeHostIp: createEgressIpProbe(async (host, port) => ({ socket: await connectSocket(host, port) }), urls),
    timing: { ...timing, ...(guard.cacheMs === undefined ? {} : { statusCacheMs: guard.cacheMs }) },
  });
}
