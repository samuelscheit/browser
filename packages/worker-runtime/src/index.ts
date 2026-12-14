import { createHash } from "node:crypto";
import { captchaGuardianSpecFromEnvironment, type CaptchaGuardianSpec } from "./captcha-guardian";
import type { BrowserRecipe, ChallengeHandler, EgressPolicy, Worker, WorkerAssignment } from "@browser-fabric/contracts";
import { FabricError } from "@browser-fabric/contracts";
import { browserContainerNetworks, internalEgressPacUrl } from "@browser-fabric/policy";
import { FABRIC_BROWSER_EXECUTABLE } from "./browser-executable";

export interface ContainerSecurity {
  dockerSocketMounted: false;
  hostHomeMounted: false;
  repositoryMounted: false;
  applicationSecretsMounted: false;
}

export interface BrowserContainerSpec {
  workerId: Worker["id"];
  leaseId?: string;
  jobId?: string;
  sessionId?: string;
  image: string;
  browserVersion: string;
  command: readonly string[];
  environment: Readonly<Record<string, string>>;
  volumes: readonly { source: string; target: string; readOnly: boolean }[];
  networks: readonly string[];
  limits: Worker["resourceLimits"];
  security: ContainerSecurity;
  cdpBind: { host: "127.0.0.1" | "private-overlay"; port: number };
  /**
   * A browser-level, Fabric-owned companion that solves the CAPTCHAs on
   * every page with llm-captcha (see captcha-guardian.ts). It is deliberately
   * part of the worker spec, not an opt-in application client feature, so all
   * ordinary CDP browser sessions receive it.
   */
  captchaGuardian?: CaptchaGuardianSpec;
  /**
   * The recipe's automatic challenge handlers, copied from the signed assignment. Executors use them to
   * decide whether this browser gets the reCAPTCHA token fallback. Absent when the recipe declares no
   * challenge set.
   */
  challengeHandlers?: readonly ChallengeHandler[];
}

export interface BrowserRuntime {
  readonly family: string;
  buildSpec(assignment: WorkerAssignment, worker: Worker, policy: EgressPolicy): BrowserContainerSpec;
}

const forbiddenEnv = /(PASSWORD|SECRET|TOKEN|COOKIE|CREDENTIAL|AUTHORIZATION|OTP|MS_TOKEN)/i;
const forbiddenRecipeLaunchFlag = /^(--(?:no-proxy-server|proxy-(?:server|pac-url|bypass-list|auto-detect)|host-resolver-rules|remote-debugging-(?:address|port)|user-data-dir)(?:=|$)|--disable-quic(?:=|$)|--force-webrtc-ip-handling-policy(?:=|$))/i;

function assertNoSecretEnvironment(environment: Record<string, string>): void {
  for (const key of Object.keys(environment)) {
    if (forbiddenEnv.test(key)) throw new FabricError("secret_rejected", `runtime environment key ${key} is not allowed; request input ephemerally`, 400);
  }
}

function runtimeNetworks(policy: EgressPolicy): string[] {
  // Ephemeral browser processes can speak CDP to the gateway on the worker overlay, but must not
  // share the control overlay with API, scheduler, or input-broker services. Every browser joins
  // the internal egress overlay, including `direct-egress`: direct traffic is still forwarded by
  // the policy sidecar and therefore cannot escape through a second Docker network.
  void policy;
  return [...browserContainerNetworks];
}

/**
 * Chrome features every managed or Fabric-launched browser runs without:
 * - `HttpsFirstBalancedModeAutoEnable`: Chrome 157+ turns on HTTPS-First "balanced mode" by
 *   itself, failing plain-http navigations to sites without working HTTPS with
 *   net::ERR_BLOCKED_BY_CLIENT behind an interstitial no automation sees, on every egress
 *   (phishing.support case 382167075931557981, http://bitboo.clock.gert.li/…). Fabric's consumers
 *   load what they are asked to load; http pages are part of that.
 * - `MacAppCodeSignClone`: on macOS, Chrome's `CodeSignCloneManager` APFS-clones
 *   `/Applications/Google Chrome.app` into `/private/var/folders/.../X/com.google.Chrome.code_sign_clone/`
 *   on startup and leaves orphaned clones behind whenever a process exits via signal or crash.
 *   Harmless no-op on Linux.
 */
export const FABRIC_DISABLED_FEATURES = ["HttpsFirstBalancedModeAutoEnable", "MacAppCodeSignClone"] as const;

/**
 * The recipe's flags with its own `--disable-features` merged into Fabric's:
 * Chrome reads only one such switch, so a second one would silently drop the
 * other's features.
 */
export function withFabricDisabledFeatures(flags: readonly string[]): string[] {
  const features = new Set<string>(FABRIC_DISABLED_FEATURES);
  const rest: string[] = [];
  for (const flag of flags) {
    const match = /^--disable-features=(.*)$/i.exec(flag);
    if (!match) {
      rest.push(flag);
      continue;
    }
    for (const feature of match[1]!.split(",")) if (feature.trim()) features.add(feature.trim());
  }
  return [...rest, `--disable-features=${[...features].join(",")}`];
}

function assertRecipeEgressFlags(recipe: BrowserRecipe): void {
  for (const flag of recipe.launch.launchFlags) {
    if (forbiddenRecipeLaunchFlag.test(flag)) {
      throw new FabricError("validation_failed", `recipe ${recipe.ref} may not override Fabric egress enforcement`, 400);
    }
  }
}

export class GenericBrowserRuntime implements BrowserRuntime {
  public constructor(readonly family: string) {}

  public buildSpec(assignment: WorkerAssignment, worker: Worker, policy: EgressPolicy): BrowserContainerSpec {
    const recipe: BrowserRecipe = assignment.recipe;
    const lease = assignment.lease;
    const session = assignment.session;
    const job = assignment.job;
    if (recipe.runtime !== this.family) throw new FabricError("validation_failed", `runtime ${this.family} cannot execute ${recipe.runtime}`, 400);
    assertRecipeEgressFlags(recipe);
    if (recipe.mode === "interactive" && !worker.capabilities.supportsInteractive) {
      throw new FabricError("worker_unavailable", "interactive recipes require an interactive-capable worker", 409);
    }
    if (lease && lease.workerId !== worker.id) throw new FabricError("authorization_denied", "assignment worker mismatch", 403);
    const profileVolume = assignment.clone?.volumeName ?? assignment.profile?.volumeName ?? assignment.lease?.ephemeralVolumeName;
    const volumes = profileVolume ? [{ source: profileVolume, target: "/fabric/profile", readOnly: false }] : [];
    if (!profileVolume && recipe.mode !== "headless") throw new FabricError("validation_failed", "an interactive browser requires a profile volume", 400);
    // Current Chromium deliberately keeps DevTools on loopback even when a
    // remote-debugging address flag asks for a wider bind. Managed containers
    // therefore expose a Fabric-owned TCP bridge on their private worker
    // network while Chromium itself remains loopback-only on 9222. Federated
    // local workers retain their direct loopback CDP endpoint.
    const chromiumDebugPort = 9222;
    const managedCdpBridgePort = 9223;
    const managedBrowser = !worker.isLocal;
    const cdpPort = managedBrowser ? managedCdpBridgePort : chromiumDebugPort;
    const egressCountry = session?.egressCountry;
    const environment: Record<string, string> = {
      FABRIC_WORKER_ID: worker.id,
      FABRIC_RUNTIME: recipe.runtime,
      FABRIC_RECIPE_REF: recipe.ref,
      FABRIC_EGRESS_POLICY_REF: policy.ref,
      ...(egressCountry ? { FABRIC_EGRESS_COUNTRY: egressCountry } : {}),
      FABRIC_CDP_PORT: String(cdpPort),
      ...(session ? { FABRIC_SESSION_ID: session.id } : {}),
      ...(job ? { FABRIC_JOB_ID: job.id } : {})
    };
    assertNoSecretEnvironment(environment);
    return {
      workerId: worker.id,
      ...(lease ? { leaseId: lease.id } : {}),
      ...(job ? { jobId: job.id } : {}),
      ...(session ? { sessionId: session.id } : {}),
      image: recipe.browserImage,
      browserVersion: recipe.browserVersion,
      command: [
        // Managed workers use the Fabric-owned launcher for both headless and
        // interactive leases so their private CDP bridge is always present.
        // Federated local workers retain their native desktop session.
        ...(managedBrowser
          ? ["/usr/local/bin/fabric-chromium-launch", FABRIC_BROWSER_EXECUTABLE]
          : [FABRIC_BROWSER_EXECUTABLE]),
        ...(recipe.mode === "headless" ? ["--headless=new"] : []),
        // Google Chrome (unlike Debian's Chromium) opens a modal first-run dialog in a fresh
        // headful profile and does not start DevTools until it is dismissed.
        "--no-first-run",
        "--no-default-browser-check",
        ...(recipe.mode === "interactive" ? ["--start-maximized"] : []),
        // A headful managed browser draws on Xvfb, which has no GPU. Without these Chrome disables
        // WebGL entirely (headless already falls back to SwiftShader), and a page without WebGL is
        // an obvious automation signal. The guardian's fingerprint script masks the renderer name.
        ...(managedBrowser && recipe.mode === "interactive" ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : []),
        ...(recipe.launch.disableServiceWorkers ? ["--disable-service-worker"] : []),
        ...withFabricDisabledFeatures(recipe.launch.launchFlags),
        // These flags are appended after immutable recipe flags so no recipe can override the
        // browser ownership, debugging boundary, or routing policy.
        // The managed launcher's bridge is the only private-overlay listener.
        // Chromium's own DevTools server is intentionally loopback-only.
        "--remote-debugging-address=127.0.0.1",
        `--remote-debugging-port=${chromiumDebugPort}`,
        `--user-data-dir=${profileVolume ? "/fabric/profile/chromium" : "/tmp/fabric-browser-profile"}`,
        // Docker's no-new-privileges setting deliberately disables Debian's
        // setuid sandbox. Managed browser containers use Chromium's user
        // namespace sandbox instead, enabled by the dedicated reviewed seccomp
        // profile selected by the controller.
        ...(!worker.isLocal ? ["--disable-setuid-sandbox"] : []),
        `--proxy-pac-url=${internalEgressPacUrl(policy, { baseUrl: process.env.FABRIC_EGRESS_PAC_BASE_URL, localWorker: worker.isLocal, ...(egressCountry ? { country: egressCountry } : {}) })}`,
        "--proxy-auto-detect=false",
        "--proxy-bypass-list=<-loopback>",
        "--disable-quic",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp"
      ],
      environment,
      volumes,
      networks: runtimeNetworks(policy),
      limits: worker.resourceLimits,
      security: { dockerSocketMounted: false, hostHomeMounted: false, repositoryMounted: false, applicationSecretsMounted: false },
      cdpBind: { host: worker.isLocal ? "127.0.0.1" : "private-overlay", port: cdpPort },
      captchaGuardian: captchaGuardianSpecFromEnvironment(),
      ...(assignment.challengeHandlerSet ? { challengeHandlers: assignment.challengeHandlerSet.handlers } : {}),
    };
  }
}

export class WorkerRuntimeRegistry {
  readonly #runtimes = new Map<string, BrowserRuntime>();

  public register(runtime: BrowserRuntime): void {
    if (this.#runtimes.has(runtime.family)) throw new Error(`runtime ${runtime.family} is already registered`);
    this.#runtimes.set(runtime.family, runtime);
  }

  public get(family: string): BrowserRuntime {
    const runtime = this.#runtimes.get(family);
    if (!runtime) throw new FabricError("not_found", `worker runtime ${family} is not registered`, 404);
    return runtime;
  }

  public list(): readonly string[] {
    return [...this.#runtimes.keys()].sort();
  }
}

export function defaultRuntimeRegistry(): WorkerRuntimeRegistry {
  const registry = new WorkerRuntimeRegistry();
  registry.register(new GenericBrowserRuntime("chrome"));
  return registry;
}

export function artifactChecksum(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}
export * from "./browser-fingerprint";
export * from "./captcha-solvers/types";
export * from "./captcha-solvers/http";
export * from "./captcha-solvers/registry";
export * from "./captcha-solvers/death-by-captcha";
export * from "./captcha-solvers/anticaptcha";
export * from "./captcha-solvers/recaptcha-fallback";
export * from "./cdp-connection";
export * from "./browser-executable";
export * from "./chromium";
export * from "./captcha-guardian";
export * from "./captcha-models";
export * from "./captcha-reports";
