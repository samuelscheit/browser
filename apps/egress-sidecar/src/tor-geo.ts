import { readFile } from "node:fs/promises";
import { connect as connectNet, type Socket } from "node:net";
import { FabricError } from "@browser-fabric/contracts";

export interface TorControlConfig {
  readonly host: string;
  readonly port: number;
  readonly cookieFile?: string;
  readonly password?: string;
}

interface TorRelay {
  readonly fingerprint: string;
  readonly ip: string;
  readonly prefix16: string;
  readonly flags: ReadonlySet<string>;
  allowsWeb?: boolean;
}

interface PendingCommand {
  resolve: (lines: string[]) => void;
  reject: (error: Error) => void;
  lines: string[];
  readingData: boolean;
}

interface PendingCircuit {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface CachedCircuit {
  readonly id: string;
  readonly builtAt: number;
}

interface TorConsensus {
  readonly fetchedAt: number;
  readonly guards: TorRelay[];
  readonly middles: TorRelay[];
  readonly exitsByCountry: Map<string, TorRelay[]>;
}

const CONNECT_TIMEOUT_MS = 10_000;
const COMMAND_TIMEOUT_MS = 15_000;
const CIRCUIT_BUILD_TIMEOUT_MS = 15_000;
const CIRCUIT_TTL_MS = 10 * 60_000;
const CONSENSUS_TTL_MS = 15 * 60_000;
const MAX_CIRCUIT_RETRIES = 3;
const MAX_MICRODESC_PROBES = 20;
const GEOIP_BATCH_SIZE = 200;

/** Parse a base64 router identity digest from `ns/all` into Tor's 40-char uppercase hex fingerprint. */
export function identityToFingerprint(identityBase64: string): string | undefined {
  const padded = identityBase64 + "=".repeat((4 - (identityBase64.length % 4)) % 4);
  const raw = Buffer.from(padded, "base64");
  return raw.byteLength === 20 ? raw.toString("hex").toUpperCase() : undefined;
}

/** Whether a Tor exit port summary (`p accept ...` or `p reject ...`) permits both HTTP (80) and HTTPS (443). */
export function exitPolicyAllowsWeb(policyLine: string): boolean {
  const match = /^p\s+(accept|reject)\s+(.+)$/.exec(policyLine.trim());
  if (!match) return false;
  const [, mode, rangesText] = match;
  const matchesPort = (port: number) =>
    rangesText!.split(",").some((entry) => {
      const part = entry.trim();
      const dash = part.indexOf("-");
      if (dash < 0) return Number(part) === port;
      const start = Number(part.slice(0, dash));
      const end = Number(part.slice(dash + 1));
      return Number.isInteger(start) && Number.isInteger(end) && port >= start && port <= end;
    });
  return mode === "accept"
    ? matchesPort(80) && matchesPort(443)
    : !matchesPort(80) && !matchesPort(443);
}

/** Parse Tor's `GETINFO ns/all` consensus text into relays with flags and web-exit capability. */
export function parseConsensusRelays(text: string): TorRelay[] {
  const relays: TorRelay[] = [];
  let current: { fingerprint: string; ip: string; prefix16: string; flags: Set<string>; allowsWeb?: boolean } | undefined;
  const flush = () => {
    if (current) relays.push(current);
    current = undefined;
  };
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith("r ")) {
      flush();
      const parts = line.split(" ");
      const fingerprint = parts[2] ? identityToFingerprint(parts[2]) : undefined;
      const ip = parts[6];
      if (!fingerprint || !ip) continue;
      const octets = ip.split(".");
      const prefix16 = octets.length === 4 ? `${octets[0]}.${octets[1]}` : ip;
      current = { fingerprint, ip, prefix16, flags: new Set() };
    } else if (current && line.startsWith("s ")) {
      for (const flag of line.slice(2).split(" ")) if (flag) current.flags.add(flag);
    } else if (current && line.startsWith("p ")) {
      current.allowsWeb = exitPolicyAllowsWeb(line);
    }
  }
  flush();
  return relays;
}

function pickRandom<T>(items: readonly T[]): T | undefined {
  if (!items.length) return undefined;
  return items[Math.floor(Math.random() * items.length)];
}

/**
 * Manages per-country 3-hop Tor circuits over Tor's ControlPort (`EXTENDCIRCUIT`
 * + `ATTACHSTREAM`) so concurrent browser sessions can pin exits to different
 * countries (e.g. `PL`, `FR`, `US`) while unpinned default Tor streams still
 * attach automatically (`ATTACHSTREAM <id> 0`).
 *
 * Connects lazily on the first country-pinned request so deployments without
 * Tor or ControlPort pay zero overhead.
 */
export class TorGeoController {
  readonly #config: TorControlConfig;
  #socket: Socket | undefined;
  #connecting: Promise<void> | undefined;
  #buffer = "";
  #pendingCommands: PendingCommand[] = [];
  #activeCommand: PendingCommand | undefined;
  #pendingCircuits = new Map<string, PendingCircuit>();
  #builtCircuits = new Set<string>();
  #failedCircuits = new Map<string, string>();
  #circuitsByCountry = new Map<string, CachedCircuit>();
  #buildingByCountry = new Map<string, Promise<string>>();
  #countryByLocalPort = new Map<number, { country: string; circuitId: string }>();
  #circuitCountry = new Map<string, string>();
  #consensus: TorConsensus | undefined;
  #fetchingConsensus: Promise<void> | undefined;
  #closed = false;

  public constructor(config: TorControlConfig) {
    this.#config = config;
  }

  /**
   * Ensure a built 3-hop circuit ending in `country` and bind `localPort` (the
   * sidecar's SOCKS5 client port) to that circuit until the stream attaches or
   * the caller invokes the returned release callback.
   */
  public async bindSocketToCountry(localPort: number, country: string): Promise<() => void> {
    const code = country.trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code)) throw new FabricError("validation_failed", "Tor exit country must be an ISO-3166 alpha-2 code", 400);
    await this.#ensureConnected();
    const circuitId = await this.#ensureCircuit(code);
    this.#countryByLocalPort.set(localPort, { country: code, circuitId });
    return () => {
      this.#countryByLocalPort.delete(localPort);
    };
  }

  public async close(): Promise<void> {
    this.#closed = true;
    this.#resetConnection(new Error("Tor geo controller closed"));
  }

  async #ensureConnected(): Promise<void> {
    if (this.#closed) throw new FabricError("worker_unavailable", "Tor geo controller is closed", 503);
    if (this.#socket && !this.#socket.destroyed) return;
    if (this.#connecting) return this.#connecting;
    const task = this.#connect();
    this.#connecting = task;
    try {
      await task;
    } finally {
      if (this.#connecting === task) this.#connecting = undefined;
    }
  }

  async #connect(): Promise<void> {
    const socket = await new Promise<Socket>((resolve, reject) => {
      const s = connectNet({ host: this.#config.host, port: this.#config.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(new FabricError("worker_unavailable", "Tor ControlPort connection timed out", 503));
      }, CONNECT_TIMEOUT_MS);
      s.once("connect", () => {
        clearTimeout(timer);
        resolve(s);
      });
      s.once("error", () => {
        clearTimeout(timer);
        s.destroy();
        reject(new FabricError("worker_unavailable", "Tor ControlPort is unavailable", 503));
      });
    });
    this.#socket = socket;
    this.#buffer = "";
    socket.on("data", (chunk: Buffer) => this.#onData(chunk));
    socket.once("close", () => this.#resetConnection(new Error("Tor ControlPort closed")));
    socket.once("error", () => this.#resetConnection(new Error("Tor ControlPort error")));

    try {
      await this.#authenticate();
      await this.#command("SETEVENTS CIRC STREAM");
      await this.#command("SETCONF __LeaveStreamsUnattached=1");
    } catch (error) {
      this.#resetConnection(error instanceof Error ? error : new Error("Tor ControlPort setup failed"));
      throw error;
    }
  }

  async #authenticate(): Promise<void> {
    if (this.#config.cookieFile) {
      let cookie: Buffer;
      try {
        cookie = await readFile(this.#config.cookieFile);
      } catch {
        throw new FabricError("worker_unavailable", "Tor ControlPort authentication cookie is unavailable", 503);
      }
      await this.#command(`AUTHENTICATE ${cookie.toString("hex")}`);
      return;
    }
    if (this.#config.password !== undefined) {
      await this.#command(`AUTHENTICATE ${JSON.stringify(this.#config.password)}`);
      return;
    }
    await this.#command("AUTHENTICATE");
  }

  #resetConnection(error: Error): void {
    const socket = this.#socket;
    this.#socket = undefined;
    if (socket && !socket.destroyed) socket.destroy();
    const pending = [
      ...(this.#activeCommand ? [this.#activeCommand] : []),
      ...this.#pendingCommands,
    ];
    this.#activeCommand = undefined;
    this.#pendingCommands = [];
    for (const command of pending) command.reject(error);
    for (const circuit of this.#pendingCircuits.values()) {
      clearTimeout(circuit.timer);
      circuit.reject(error);
    }
    this.#pendingCircuits.clear();
    this.#builtCircuits.clear();
    this.#failedCircuits.clear();
    this.#circuitsByCountry.clear();
    this.#circuitCountry.clear();
    this.#countryByLocalPort.clear();
  }

  #command(line: string): Promise<string[]> {
    const socket = this.#socket;
    if (!socket || socket.destroyed) {
      return Promise.reject(new FabricError("worker_unavailable", "Tor ControlPort is not connected", 503));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#pendingCommands.indexOf(entry);
        if (idx >= 0) this.#pendingCommands.splice(idx, 1);
        if (this.#activeCommand === entry) this.#activeCommand = undefined;
        reject(new FabricError("worker_unavailable", "Tor ControlPort command timed out", 503));
      }, COMMAND_TIMEOUT_MS);
      const entry: PendingCommand = {
        lines: [],
        readingData: false,
        resolve: (lines) => { clearTimeout(timer); resolve(lines); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      };
      this.#pendingCommands.push(entry);
      socket.write(`${line}\r\n`);
    });
  }

  #onData(chunk: Buffer): void {
    this.#buffer += chunk.toString("utf8");
    for (;;) {
      const idx = this.#buffer.indexOf("\r\n");
      if (idx < 0) break;
      const line = this.#buffer.slice(0, idx);
      this.#buffer = this.#buffer.slice(idx + 2);
      this.#onLine(line);
    }
  }

  #onLine(line: string): void {
    if (this.#activeCommand?.readingData) {
      if (line === ".") {
        this.#activeCommand.readingData = false;
        return;
      }
      this.#activeCommand.lines.push(line.startsWith("..") ? line.slice(1) : line);
      return;
    }
    if (line.startsWith("650")) {
      this.#onEvent(line.slice(4));
      return;
    }
    if (!this.#activeCommand) {
      this.#activeCommand = this.#pendingCommands.shift();
    }
    const active = this.#activeCommand;
    if (!active) return;
    const code = line.slice(0, 3);
    const sep = line[3];
    const rest = line.slice(4);
    if (sep === "+") {
      active.lines.push(rest);
      active.readingData = true;
      return;
    }
    if (sep === "-") {
      active.lines.push(rest);
      return;
    }
    if (sep === " ") {
      this.#activeCommand = undefined;
      if (code.startsWith("2")) {
        active.lines.push(rest);
        active.resolve(active.lines);
      } else {
        active.reject(new FabricError("worker_unavailable", `Tor ControlPort error ${code}: ${rest}`, 502));
      }
    }
  }

  #onEvent(event: string): void {
    const parts = event.split(" ");
    const kind = parts[0];
    if (kind === "CIRC") {
      const circuitId = parts[1];
      const status = parts[2];
      if (!circuitId || !status) return;
      if (status === "BUILT") {
        this.#builtCircuits.add(circuitId);
        this.#failedCircuits.delete(circuitId);
        const pending = this.#pendingCircuits.get(circuitId);
        if (pending) {
          this.#pendingCircuits.delete(circuitId);
          clearTimeout(pending.timer);
          pending.resolve();
        }
      } else if (status === "FAILED" || status === "CLOSED") {
        this.#builtCircuits.delete(circuitId);
        const pending = this.#pendingCircuits.get(circuitId);
        if (pending) {
          this.#pendingCircuits.delete(circuitId);
          clearTimeout(pending.timer);
          pending.reject(new FabricError("worker_unavailable", `Tor circuit ${circuitId} ${status.toLowerCase()}`, 502));
        } else {
          this.#failedCircuits.set(circuitId, status.toLowerCase());
          if (this.#failedCircuits.size > 256) {
            const oldest = this.#failedCircuits.keys().next().value;
            if (oldest !== undefined) this.#failedCircuits.delete(oldest);
          }
        }
        const country = this.#circuitCountry.get(circuitId);
        if (country && this.#circuitsByCountry.get(country)?.id === circuitId) {
          this.#circuitsByCountry.delete(country);
        }
        this.#circuitCountry.delete(circuitId);
      }
      return;
    }
    if (kind === "STREAM") {
      const streamId = parts[1];
      const status = parts[2];
      const circuitId = parts[3];
      if (!streamId || !status) return;
      if (status === "NEW") {
        const sourcePart = parts.find((part) => part.startsWith("SOURCE_ADDR="));
        const portMatch = sourcePart ? /:(\d+)$/.exec(sourcePart) : null;
        const localPort = portMatch ? Number(portMatch[1]) : undefined;
        const binding = localPort !== undefined ? this.#countryByLocalPort.get(localPort) : undefined;
        const targetCircuit = binding?.circuitId ?? "0";
        void this.#command(`ATTACHSTREAM ${streamId} ${targetCircuit}`).catch(() => {
          // If the pinned circuit died before attach, fail the stream cleanly rather than leaking another country.
          if (binding) {
            if (this.#circuitsByCountry.get(binding.country)?.id === binding.circuitId) {
              this.#circuitsByCountry.delete(binding.country);
            }
            void this.#command(`CLOSESTREAM ${streamId} 6`).catch(() => undefined);
          }
        });
      } else if ((status === "DETACHED" || status === "FAILED") && circuitId && circuitId !== "0") {
        const country = this.#circuitCountry.get(circuitId);
        if (country && this.#circuitsByCountry.get(country)?.id === circuitId) {
          this.#circuitsByCountry.delete(country);
        }
      }
    }
  }

  async #ensureConsensus(): Promise<TorConsensus> {
    if (this.#consensus && Date.now() - this.#consensus.fetchedAt < CONSENSUS_TTL_MS) {
      return this.#consensus;
    }
    if (!this.#fetchingConsensus) {
      this.#fetchingConsensus = this.#refreshConsensus().finally(() => {
        this.#fetchingConsensus = undefined;
      });
    }
    await this.#fetchingConsensus;
    if (!this.#consensus) throw new FabricError("worker_unavailable", "Tor consensus is unavailable", 503);
    return this.#consensus;
  }

  async #refreshConsensus(): Promise<void> {
    const lines = await this.#command("GETINFO ns/all");
    const relays = parseConsensusRelays(lines.join("\n"));
    const runningValid = relays.filter((relay) => relay.flags.has("Running") && relay.flags.has("Valid"));
    const fast = runningValid.filter((relay) => relay.flags.has("Fast"));
    const guards = fast.filter((relay) => relay.flags.has("Guard"));
    const exits = runningValid.filter((relay) => relay.flags.has("Exit") && !relay.flags.has("BadExit") && relay.allowsWeb !== false);
    const exitsByCountry = new Map<string, TorRelay[]>();

    for (let index = 0; index < exits.length; index += GEOIP_BATCH_SIZE) {
      const batch = exits.slice(index, index + GEOIP_BATCH_SIZE);
      const uniqueIps = [...new Set(batch.map((relay) => relay.ip))];
      const query = uniqueIps.map((ip) => `ip-to-country/${ip}`).join(" ");
      const answerLines = await this.#command(`GETINFO ${query}`);
      const countryByIp = new Map<string, string>();
      for (const line of answerLines) {
        const match = /^ip-to-country\/([^=]+)=([a-zA-Z]{2})$/.exec(line.trim());
        if (match) countryByIp.set(match[1]!, match[2]!.toUpperCase());
      }
      for (const relay of batch) {
        const country = countryByIp.get(relay.ip);
        if (!country) continue;
        const bucket = exitsByCountry.get(country) ?? [];
        bucket.push(relay);
        exitsByCountry.set(country, bucket);
      }
    }

    this.#consensus = {
      fetchedAt: Date.now(),
      guards: guards.length ? guards : runningValid,
      middles: fast.length ? fast : runningValid,
      exitsByCountry,
    };
  }

  async #ensureCircuit(country: string): Promise<string> {
    const cached = this.#circuitsByCountry.get(country);
    if (cached && Date.now() - cached.builtAt < CIRCUIT_TTL_MS) return cached.id;
    const inflight = this.#buildingByCountry.get(country);
    if (inflight) return inflight;
    const task = this.#buildCircuitForCountry(country).finally(() => {
      if (this.#buildingByCountry.get(country) === task) this.#buildingByCountry.delete(country);
    });
    this.#buildingByCountry.set(country, task);
    return task;
  }

  async #exitAllowsWeb(relay: TorRelay): Promise<boolean> {
    if (relay.allowsWeb !== undefined) return relay.allowsWeb;
    try {
      const lines = await this.#command(`GETINFO md/id/${relay.fingerprint}`);
      const policyLine = lines.find((line) => line.trim().startsWith("p "));
      relay.allowsWeb = policyLine ? exitPolicyAllowsWeb(policyLine) : true;
    } catch {
      // If microdescriptor lookup is unavailable, rely on Tor's consensus Exit flag.
      relay.allowsWeb = true;
    }
    return relay.allowsWeb;
  }

  async #buildCircuitForCountry(country: string): Promise<string> {
    const consensus = await this.#ensureConsensus();
    const exits = consensus.exitsByCountry.get(country) ?? [];
    if (!exits.length) {
      throw new FabricError("worker_unavailable", `no Tor exit relay is available in country ${country}`, 503);
    }
    // Prefer Fast exits when available.
    const fastExits = exits.filter((relay) => relay.flags.has("Fast"));
    const pool = fastExits.length ? [...fastExits] : [...exits];
    let lastError: unknown;
    let attempts = 0;
    let probes = 0;
    while (pool.length > 0 && attempts < MAX_CIRCUIT_RETRIES && probes < MAX_MICRODESC_PROBES) {
      probes++;
      const exitIndex = Math.floor(Math.random() * pool.length);
      const exit = pool.splice(exitIndex, 1)[0]!;
      if (!await this.#exitAllowsWeb(exit)) continue;
      attempts++;
      const guardPool = consensus.guards.filter((relay) => relay.fingerprint !== exit.fingerprint && relay.prefix16 !== exit.prefix16);
      const guard = pickRandom(guardPool) ?? pickRandom(consensus.guards.filter((relay) => relay.fingerprint !== exit.fingerprint));
      const middlePool = consensus.middles.filter((relay) =>
        relay.fingerprint !== exit.fingerprint
        && relay.fingerprint !== guard?.fingerprint
        && relay.prefix16 !== exit.prefix16
        && relay.prefix16 !== guard?.prefix16,
      );
      const middle = pickRandom(middlePool) ?? pickRandom(consensus.middles.filter((relay) => relay.fingerprint !== exit.fingerprint && relay.fingerprint !== guard?.fingerprint));
      const hops = [guard, middle, exit].filter((relay): relay is TorRelay => Boolean(relay));
      const path = hops.map((relay) => `$${relay.fingerprint}`).join(",");
      try {
        const lines = await this.#command(`EXTENDCIRCUIT 0 ${path}`);
        const match = /^EXTENDED\s+(\S+)/.exec(lines[0] ?? "");
        if (!match) throw new FabricError("worker_unavailable", "Tor ControlPort returned no circuit ID", 502);
        const circuitId = match[1]!;
        this.#circuitCountry.set(circuitId, country);
        await this.#waitBuilt(circuitId);
        this.#circuitsByCountry.set(country, { id: circuitId, builtAt: Date.now() });
        return circuitId;
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError instanceof Error ? lastError : new FabricError("worker_unavailable", `could not build a Tor circuit in country ${country}`, 503);
  }

  #waitBuilt(circuitId: string): Promise<void> {
    if (this.#builtCircuits.has(circuitId)) {
      return Promise.resolve();
    }
    const failedStatus = this.#failedCircuits.get(circuitId);
    if (failedStatus) {
      this.#failedCircuits.delete(circuitId);
      return Promise.reject(new FabricError("worker_unavailable", `Tor circuit ${circuitId} ${failedStatus}`, 502));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pendingCircuits.delete(circuitId);
        reject(new FabricError("worker_unavailable", `Tor circuit ${circuitId} timed out while building`, 503));
      }, CIRCUIT_BUILD_TIMEOUT_MS);
      this.#pendingCircuits.set(circuitId, { resolve, reject, timer });
    });
  }
}
