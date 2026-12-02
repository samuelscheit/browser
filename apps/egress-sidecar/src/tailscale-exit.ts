import { request as httpRequest } from "node:http";
import { FabricError } from "@browser-fabric/contracts";

export interface TailscaleExitGuardConfig {
  readonly socketPath: string;
  readonly cacheMs?: number;
}

interface TailscalePeerStatus {
  readonly ID?: unknown;
  readonly HostName?: unknown;
  readonly ExitNode?: unknown;
  readonly ExitNodeOption?: unknown;
  readonly Online?: unknown;
}

interface TailscaleStatusPayload {
  readonly BackendState?: unknown;
  readonly ExitNodeStatus?: {
    readonly ID?: unknown;
    readonly Online?: unknown;
  } | null;
  readonly Peer?: Record<string, TailscalePeerStatus> | null;
}

const DEFAULT_CACHE_MS = 5_000;
const PROBE_TIMEOUT_MS = 2_000;
const MAX_STATUS_BYTES = 1024 * 1024;

export type TailscaleExitCheck =
  | { readonly ok: true; readonly exitNodeId: string; readonly hostName?: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Evaluate Tailscale's `/localapi/v0/status` payload and allow traffic ONLY when
 * an exit node is selected, online, AND actively advertising itself as an exit
 * node (`ExitNodeOption === true`). Tailscale in `TS_USERSPACE=true` mode falls
 * open to the container's own host IP when the selected peer stops advertising
 * (`ExitNodeOption === false`), so this check prevents silent datacenter leaks.
 */
export function evaluateTailscaleExitStatus(raw: unknown): TailscaleExitCheck {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, reason: "Tailscale status response is invalid" };
  }
  const status = raw as TailscaleStatusPayload;
  if (status.BackendState !== "Running") {
    return { ok: false, reason: `Tailscale backend is not running (${String(status.BackendState ?? "unknown")})` };
  }
  const exitStatus = status.ExitNodeStatus;
  if (!exitStatus || typeof exitStatus !== "object" || typeof exitStatus.ID !== "string" || !exitStatus.ID) {
    return { ok: false, reason: "Tailscale has no active exit node configured" };
  }
  if (exitStatus.Online !== true) {
    return { ok: false, reason: `Tailscale exit node ${exitStatus.ID} is offline` };
  }
  const peers = status.Peer && typeof status.Peer === "object" ? Object.values(status.Peer) : [];
  const peer = peers.find((candidate) => candidate && typeof candidate === "object" && candidate.ID === exitStatus.ID);
  if (!peer) {
    return { ok: false, reason: `Tailscale exit node ${exitStatus.ID} is absent from peer table` };
  }
  const hostName = typeof peer.HostName === "string" && peer.HostName ? peer.HostName : undefined;
  const label = hostName ?? exitStatus.ID;
  if (peer.Online !== true) {
    return { ok: false, reason: `Tailscale exit node ${label} is offline` };
  }
  if (peer.ExitNode !== true) {
    return { ok: false, reason: `Tailscale peer ${label} is not active as exit node` };
  }
  if (peer.ExitNodeOption !== true) {
    return { ok: false, reason: `Tailscale exit node ${label} is not advertising as an exit node` };
  }
  return { ok: true, exitNodeId: exitStatus.ID, ...(hostName ? { hostName } : {}) };
}

function queryTailscaleStatus(socketPath: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        path: "/localapi/v0/status",
        method: "GET",
        headers: { Host: "local-tailscaled.sock" },
        timeout: PROBE_TIMEOUT_MS,
      },
      (res) => {
        if ((res.statusCode ?? 0) < 200 || (res.statusCode ?? 0) >= 300) {
          res.resume();
          reject(new Error(`Tailscale localapi returned HTTP ${res.statusCode ?? 0}`));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_STATUS_BYTES) {
            req.destroy(new Error("Tailscale status payload exceeds limit"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
          } catch {
            reject(new Error("Tailscale status response is not valid JSON"));
          }
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error("Tailscale localapi status timed out")));
    req.on("error", reject);
    req.end();
  });
}

/**
 * Fail-closed guard for a Tailscale userspace SOCKS5 egress listener. Caches
 * passing checks for `cacheMs` (default 5s) and coalesces concurrent probes so
 * bursts share one Unix-socket read while failures are never bypassed.
 */
export class TailscaleExitGuard {
  readonly #socketPath: string;
  readonly #cacheMs: number;
  #lastOkAt = 0;
  #inflight: Promise<void> | undefined;

  public constructor(config: TailscaleExitGuardConfig) {
    this.#socketPath = config.socketPath;
    this.#cacheMs = config.cacheMs ?? DEFAULT_CACHE_MS;
  }

  public async assertReady(): Promise<void> {
    if (this.#cacheMs > 0 && this.#lastOkAt > 0 && Date.now() - this.#lastOkAt < this.#cacheMs) {
      return;
    }
    if (this.#inflight) return this.#inflight;
    const probe = this.#probe().finally(() => {
      if (this.#inflight === probe) this.#inflight = undefined;
    });
    this.#inflight = probe;
    return probe;
  }

  async #probe(): Promise<void> {
    let payload: unknown;
    try {
      payload = await queryTailscaleStatus(this.#socketPath);
    } catch (error) {
      this.#lastOkAt = 0;
      throw new FabricError(
        "worker_unavailable",
        `residential Tailscale exit check failed: ${error instanceof Error ? error.message : String(error)}`,
        502,
      );
    }
    const check = evaluateTailscaleExitStatus(payload);
    if (!check.ok) {
      this.#lastOkAt = 0;
      throw new FabricError("worker_unavailable", check.reason, 502);
    }
    this.#lastOkAt = Date.now();
  }
}
