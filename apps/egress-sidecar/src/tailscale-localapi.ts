import { request as httpRequest } from "node:http";

const REQUEST_TIMEOUT_MS = 2_000;
const MAX_RESPONSE_BYTES = 1024 * 1024;

/**
 * The three tailscaled localapi calls the residential exit monitor needs. Writes (`setExitNode`,
 * `shutdown`) require the caller to be root, tailscaled's own uid, or the operator; on Linux the
 * egress sidecar gets them by running as the same uid as the exit's tailscaled.
 */
export interface TailscaleLocalApi {
  status(): Promise<unknown>;
  /** PATCH the exit node pref; `""` clears it. */
  setExitNode(nodeId: string): Promise<void>;
  /**
   * Make tailscaled exit (`POST /localapi/v0/shutdown`). The container's restart policy brings it
   * back. tailscaled refuses unless its syspolicy sets `AllowTailscaledRestart`.
   */
  shutdown(): Promise<void>;
}

function localApiRequest(socketPath: string, method: "GET" | "PATCH" | "POST", path: string, body?: unknown): Promise<string> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        path: `/localapi/v0/${path}`,
        method,
        headers: {
          Host: "local-tailscaled.sock",
          ...(payload === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) }),
        },
        timeout: REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.byteLength;
          if (size > MAX_RESPONSE_BYTES) {
            req.destroy(new Error(`Tailscale localapi ${path} response exceeds limit`));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 0;
          if (status < 200 || status >= 300) {
            reject(new Error(`Tailscale localapi ${method} ${path} returned HTTP ${status}: ${text.trim().slice(0, 200)}`));
            return;
          }
          resolve(text);
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new Error(`Tailscale localapi ${path} timed out`)));
    req.on("error", reject);
    req.end(payload);
  });
}

export function tailscaleLocalApi(socketPath: string): TailscaleLocalApi {
  return {
    async status() {
      const text = await localApiRequest(socketPath, "GET", "status");
      try {
        return JSON.parse(text);
      } catch {
        throw new Error("Tailscale status response is not valid JSON");
      }
    },
    async setExitNode(nodeId) {
      await localApiRequest(socketPath, "PATCH", "prefs", { ExitNodeIDSet: true, ExitNodeID: nodeId });
    },
    async shutdown() {
      await localApiRequest(socketPath, "POST", "shutdown");
    },
  };
}
