import { describe, expect, test } from "bun:test";
import { DEFAULT_LLM_CAPTCHA_REPORT_REPO, llmCaptchaReporter, type SolveResult } from "@browser-fabric/worker-runtime";
import { captchaSolvingFromEnvironment } from "../apps/worker-manager/src/captcha-solver-factory";

const FAILED = { state: "failed", detail: "hcaptcha-challenge: not solved in 8 rounds", rounds: [] } as unknown as SolveResult;

/** A GitHub API that records requests and refuses them all, so each report is one request. */
function refusingGitHub() {
  const requests: { url: string; method: string; authorization: string | null }[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? "GET", authorization: new Headers(init?.headers).get("authorization") });
    return new Response("unavailable", { status: 503 });
  }) as typeof globalThis.fetch;
  return { requests, fetch };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
}

describe("llm-captcha failure reports", () => {
  test("files to the solver's repository with the token through the given fetch, and logs a failed report", async () => {
    const github = refusingGitHub();
    const logs: [string, Record<string, unknown> | undefined][] = [];
    const report = llmCaptchaReporter({ token: "ghp_test", model: "claude-opus-5-5", fetch: github.fetch, logger: (event, details) => logs.push([event, details]) });
    report({ result: FAILED, pageOrigin: "https://corp.markmonitor.com" });
    await settle();
    expect(github.requests).toEqual([{ url: `https://api.github.com/repos/${DEFAULT_LLM_CAPTCHA_REPORT_REPO}`, method: "GET", authorization: "Bearer ghp_test" }]);
    expect(logs).toEqual([["failure-report-failed", { url: "https://corp.markmonitor.com", error: expect.stringContaining("503") }]]);
  });

  test("files at most perDay a UTC day, then skips until the next day", async () => {
    const github = refusingGitHub();
    const logs: string[] = [];
    let now = new Date("2026-12-12T23:59:00Z");
    const report = llmCaptchaReporter({ token: "t", repo: "owner/issues", fixtureRepo: "owner/fixtures", perDay: 2, model: "m", fetch: github.fetch, logger: (event) => logs.push(event), now: () => now });
    for (let i = 0; i < 3; i += 1) report({ result: FAILED, pageOrigin: "https://example.test" });
    await settle();
    // Fixtures go to the fixture repository first.
    expect(github.requests.map(({ url }) => url)).toEqual(["https://api.github.com/repos/owner/fixtures", "https://api.github.com/repos/owner/fixtures"]);
    expect(logs.filter((event) => event === "failure-report-skipped")).toHaveLength(1);
    now = new Date("2026-12-13T00:00:01Z");
    report({ result: FAILED, pageOrigin: "https://example.test" });
    await settle();
    expect(github.requests).toHaveLength(3);
  });

  test("the manager reports only with a provisioned token, and rejects a bad daily limit", async () => {
    const dir = `${process.env.TMPDIR ?? "/tmp"}/captcha-reports-${Date.now()}`;
    await Bun.write(`${dir}/placeholder`, "# not-yet-provisioned\n");
    // Without a token (missing file or the bootstrap's placeholder) the guardian factory gets no reporter;
    // either way the factory builds.
    for (const file of [undefined, `${dir}/placeholder`, `${dir}/missing`]) {
      const solving = await captchaSolvingFromEnvironment("http://sidecar:11003", { ...(file ? { FABRIC_LLM_CAPTCHA_REPORT_TOKEN_FILE: file } : {}) });
      expect(typeof solving.captchaGuardianFactory).toBe("function");
    }
    await Bun.write(`${dir}/token`, "ghp_real\n");
    await expect(captchaSolvingFromEnvironment("http://sidecar:11003", { FABRIC_LLM_CAPTCHA_REPORT_TOKEN_FILE: `${dir}/token`, FABRIC_LLM_CAPTCHA_REPORTS_PER_DAY: "-1" })).rejects.toThrow("FABRIC_LLM_CAPTCHA_REPORTS_PER_DAY");
    await expect(captchaSolvingFromEnvironment("http://sidecar:11003", { FABRIC_LLM_CAPTCHA_REPORT_TOKEN_FILE: `${dir}/token`, FABRIC_LLM_CAPTCHA_REPORTS_PER_DAY: "2.5" })).rejects.toThrow("FABRIC_LLM_CAPTCHA_REPORTS_PER_DAY");
    expect(await captchaSolvingFromEnvironment("http://sidecar:11003", { FABRIC_LLM_CAPTCHA_REPORT_TOKEN_FILE: `${dir}/token`, FABRIC_LLM_CAPTCHA_REPORTS_PER_DAY: "5" })).toBeTruthy();
  });
});
