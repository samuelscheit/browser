import { isIP, type Socket } from "node:net";

/** Public IPv4-only echo services that answer a plain HTTP/1.0 GET with the caller's address. */
export const DEFAULT_IP_ECHO_URLS: readonly string[] = [
  "http://api.ipify.org/",
  "http://ipv4.icanhazip.com/",
  "http://checkip.amazonaws.com/",
];

const PROBE_DEADLINE_MS = 4_000;
const MAX_RESPONSE_BYTES = 8 * 1024;

/** Opens a TCP stream to host:port (directly or through an upstream proxy). */
export type StreamOpener = (host: string, port: number) => Promise<{ socket: Socket; rest?: Buffer }>;

function echoTarget(url: string): { host: string; port: number; path: string } {
  const parsed = new URL(url);
  if (parsed.protocol !== "http:" || !parsed.hostname) throw new Error(`IP echo URL ${url} must be plain http`);
  return { host: parsed.hostname.replace(/^\[|\]$/g, ""), port: Number(parsed.port || 80), path: `${parsed.pathname || "/"}${parsed.search}` };
}

/** Parse an HTTP/1.x response whose body is a bare IP address. */
export function parseEchoResponse(raw: Buffer): string {
  const text = raw.toString("latin1");
  const boundary = text.indexOf("\r\n\r\n");
  if (boundary < 0) throw new Error("IP echo response is incomplete");
  const status = /^HTTP\/1\.[01] (\d{3})/.exec(text)?.[1];
  if (status !== "200") throw new Error(`IP echo returned HTTP ${status ?? "?"}`);
  const ip = text.slice(boundary + 4).trim();
  if (!isIP(ip)) throw new Error("IP echo body is not an IP address");
  return ip;
}

/** The deadline covers the upstream handshake too: a stale SOCKS path can accept and then never answer. */
function fetchEchoIp(open: StreamOpener, url: string, timeoutMs: number): Promise<string> {
  const { host, port, path } = echoTarget(url);
  return new Promise((resolve, reject) => {
    let socket: Socket | undefined;
    let settled = false;
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (error?: Error, ip?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      if (error) reject(error);
      else resolve(ip!);
    };
    const timer = setTimeout(() => finish(new Error("IP echo timed out")), timeoutMs);
    const collect = (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_RESPONSE_BYTES) finish(new Error("IP echo response exceeds limit"));
      else chunks.push(chunk);
    };
    open(host, port).then(
      (stream) => {
        socket = stream.socket;
        if (settled) {
          socket.destroy();
          return;
        }
        if (stream.rest?.byteLength) collect(stream.rest);
        socket.on("data", collect);
        socket.once("error", (error) => finish(error));
        socket.once("close", () => {
          try {
            finish(undefined, parseEchoResponse(Buffer.concat(chunks)));
          } catch (error) {
            finish(error as Error);
          }
        });
        socket.resume();
        socket.write(`GET ${path} HTTP/1.0\r\nHost: ${host}\r\nUser-Agent: browser-fabric-egress-probe\r\nConnection: close\r\n\r\n`);
      },
      (error: unknown) => finish(error instanceof Error ? error : new Error(String(error))),
    );
  });
}

/**
 * A probe for the public IP a stream opener egresses from. Echo services are tried in turn within
 * one deadline, so a dead path fails in `deadlineMs` rather than once per service. A probe that
 * fails starts the next one at the following service: one blackholed service costs one probe.
 */
export function createEgressIpProbe(open: StreamOpener, urls: readonly string[], deadlineMs = PROBE_DEADLINE_MS): () => Promise<string> {
  if (urls.length === 0) throw new Error("IP echo URL list is empty");
  let start = 0;
  return async () => {
    const deadline = Date.now() + deadlineMs;
    const errors: string[] = [];
    for (let offset = 0; offset < urls.length; offset += 1) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const url = urls[(start + offset) % urls.length]!;
      try {
        return await fetchEchoIp(open, url, remaining);
      } catch (error) {
        errors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    start = (start + 1) % urls.length;
    throw new Error(`no IP echo answered (${errors.join("; ")})`);
  };
}
