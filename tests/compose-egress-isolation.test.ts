import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { parseEgressConfig } from "../apps/egress-sidecar/src/config";
import { browserContainerNetworks } from "@browser-fabric/policy";
import { egressExitHosts, egressIsolationViolations } from "../scripts/compose-egress-isolation";

const composePath = new URL("../deploy/compose/compose.yml", import.meta.url);
const sidecarConfigPath = new URL("../deploy/compose/egress-sidecar.json", import.meta.url);

type Services = Record<string, { networks?: unknown; network_mode?: unknown; ports?: unknown }>;

async function deployment(): Promise<{ services: Services; exitHosts: string[] }> {
  const compose = Bun.YAML.parse(await readFile(composePath, "utf8")) as { services: Services };
  const sidecar = parseEgressConfig(JSON.parse(await readFile(sidecarConfigPath, "utf8")));
  return { services: compose.services, exitHosts: egressExitHosts(sidecar) };
}

function check(services: Services, exitHosts = ["fabric-tor"]): string[] {
  return egressIsolationViolations({ services, sidecarService: "fabric-egress-sidecar", leaseNetworks: browserContainerNetworks, exitHosts });
}

describe("Compose egress isolation", () => {
  test("the checked-in deployment keeps every sidecar upstream off the browsers' networks", async () => {
    const { services, exitHosts } = await deployment();
    expect(exitHosts).toContain("fabric-tor");
    expect(check(services, exitHosts)).toEqual([]);
  });

  test("Tor back on the egress network (the layout before fabric-exits) is a violation", async () => {
    const { services, exitHosts } = await deployment();
    const leaky = { ...services, "fabric-tor": { ...services["fabric-tor"], networks: ["fabric-egress", "fabric-egress-external"] } };
    expect(check(leaky, exitHosts)).toEqual([
      "fabric-tor joins fabric-egress, a network leased browsers join: they can dial it past fabric-egress-sidecar",
      "fabric-tor shares fabric-egress with fabric-worker-manager; only fabric-egress-sidecar may reach it",
    ]);
  });

  test("an exit on the worker network or any network another service joins is a violation", () => {
    expect(check({
      "fabric-egress-sidecar": { networks: ["fabric-egress", "fabric-exits"] },
      "fabric-tor": { networks: { "fabric-exits": null, "fabric-workers": {} } },
      "fabric-worker-chrome": { networks: ["fabric-workers"] },
      "fabric-api": { networks: ["fabric-exits"] },
    })).toEqual([
      "fabric-tor shares fabric-exits with fabric-api; only fabric-egress-sidecar may reach it",
      "fabric-tor joins fabric-workers, a network leased browsers join: they can dial it past fabric-egress-sidecar",
      "fabric-tor shares fabric-workers with fabric-worker-chrome; only fabric-egress-sidecar may reach it",
    ]);
  });

  test("a declared exposure lets services on that network reach the exit, but never on a network browsers join", () => {
    const services: Services = {
      "fabric-egress-sidecar": { networks: ["fabric-exits"] },
      "fabric-residential-exit": { networks: ["fabric-exits", "consumer-phishing", "fabric-egress"] },
      "fabric-relay-phishing": { networks: ["consumer-phishing"] },
      "fabric-worker-manager": { networks: ["fabric-egress"] },
    };
    const run = (exposedNetworks?: Record<string, string[]>) => egressIsolationViolations({ services, sidecarService: "fabric-egress-sidecar", leaseNetworks: browserContainerNetworks, exitHosts: ["fabric-residential-exit"], ...(exposedNetworks ? { exposedNetworks } : {}) });
    expect(run()).toEqual([
      "fabric-residential-exit shares consumer-phishing with fabric-relay-phishing; only fabric-egress-sidecar may reach it",
      "fabric-residential-exit joins fabric-egress, a network leased browsers join: they can dial it past fabric-egress-sidecar",
      "fabric-residential-exit shares fabric-egress with fabric-worker-manager; only fabric-egress-sidecar may reach it",
    ]);
    // Declaring the browsers' network changes nothing for browsers; the consumer overlay is allowed.
    expect(run({ "fabric-residential-exit": ["consumer-phishing", "fabric-egress"] })).toEqual([
      "fabric-residential-exit joins fabric-egress, a network leased browsers join: they can dial it past fabric-egress-sidecar",
    ]);
    // An exposure declared for another exit does not apply.
    expect(run({ "fabric-tor": ["consumer-phishing"] })).toHaveLength(3);
  });

  test("exits may share their networks with each other and the sidecar", () => {
    expect(check({
      "fabric-egress-sidecar": { networks: ["fabric-egress", "fabric-exits", "fabric-egress-external"] },
      "fabric-tor": { networks: ["fabric-exits", "fabric-egress-external"] },
      "fabric-residential-exit": { networks: { "fabric-exits": null, "fabric-egress-external": null } },
      "fabric-worker-manager": { networks: ["fabric-egress", "fabric-workers"] },
      "fabric-volume-bootstrap": { network_mode: "none" },
    }, ["fabric-tor", "fabric-residential-exit", "proxy.example"])).toEqual([]);
  });

  test("a service without networks is on the default network, and so is an exit without networks", () => {
    expect(check({
      "fabric-egress-sidecar": { networks: ["fabric-exits"] },
      "fabric-tor": {},
      "fabric-debug": {},
    })).toEqual([
      "fabric-tor shares default with fabric-debug; only fabric-egress-sidecar may reach it",
      "fabric-egress-sidecar shares no network with fabric-tor",
    ]);
  });

  test("sharing an exit's network namespace counts as joining its networks", () => {
    expect(check({
      "fabric-egress-sidecar": { networks: ["fabric-exits"] },
      "fabric-tor": { networks: ["fabric-exits"] },
      "fabric-debug": { network_mode: "service:fabric-tor" },
    })).toEqual(["fabric-tor shares fabric-exits with fabric-debug; only fabric-egress-sidecar may reach it"]);
  });

  test("host networking or published ports expose an exit beyond the sidecar", () => {
    expect(check({
      "fabric-egress-sidecar": { networks: ["fabric-exits"] },
      "fabric-tor": { network_mode: "host", ports: ["9050:9050"] },
    })).toEqual([
      "fabric-tor uses host networking instead of a network shared only with fabric-egress-sidecar",
      "fabric-egress-sidecar shares no network with fabric-tor",
      "fabric-tor publishes ports on the host",
    ]);
  });

  test("exit hosts come from listener upstream URLs and Tor control hosts", () => {
    const config = parseEgressConfig({
      version: 1,
      listeners: [
        { id: "direct", port: 11_000, mode: "direct" },
        { id: "tor", port: 11_002, mode: "proxy", upstreamUrls: ["socks5h://fabric-tor:9050"], torControl: { host: "fabric-tor-control", port: 9051 } },
        { id: "residential", port: 11_004, mode: "proxy", upstreamUrls: ["socks5h://fabric-residential-exit:1055"] },
      ],
      policies: [{ ref: "egress_direct@1", defaultListenerId: "direct" }],
    });
    expect(egressExitHosts(config).sort()).toEqual(["fabric-residential-exit", "fabric-tor", "fabric-tor-control"]);
  });
});
