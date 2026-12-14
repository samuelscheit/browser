/**
 * Failed CAPTCHA solves as llm-captcha failure reports: each becomes an issue in the solver's
 * repository, with its rounds (the frames the model saw, its answers, the vendor's verdicts) and the
 * challenge frame's markup pushed as fixtures, ready to be labelled and replayed there. Without them a
 * production failure leaves nothing to fix it from.
 *
 * Reports carry the page's origin only (as the guardian's telemetry does) and nothing of the page
 * outside the challenge frame. They leave through the same egress sidecar listener as model requests.
 */
import { BUILD, reportToGitHub } from "llm-captcha-solver";
import type { CaptchaFailureReporter, CaptchaGuardianLogger } from "./captcha-guardian-types";

/** The solver's own repository: its issues are where failures get fixed. */
export const DEFAULT_LLM_CAPTCHA_REPORT_REPO = "samuelscheit/llm-captcha-solver";
/** Reports per UTC day at most: a challenge that fails everywhere must not flood the tracker. */
export const DEFAULT_LLM_CAPTCHA_REPORTS_PER_DAY = 20;

export interface LlmCaptchaReporterConfig {
  /** GitHub token with `issues: write` on `repo` and `contents: write` on `fixtureRepo`. */
  token: string;
  /** owner/name that gets the issues. */
  repo?: string;
  /** owner/name that gets the fixture branches; default `repo`. */
  fixtureRepo?: string;
  perDay?: number;
  /** The guardian's first model, named in the report. */
  model: string;
  fetch: typeof globalThis.fetch;
  logger?: CaptchaGuardianLogger;
  now?: () => Date;
}

/** A reporter that files each failure in the background, at most `perDay` a day; its errors are only logged. */
export function llmCaptchaReporter(config: LlmCaptchaReporterConfig): CaptchaFailureReporter {
  const repo = config.repo?.trim() || DEFAULT_LLM_CAPTCHA_REPORT_REPO;
  const fixtureRepo = config.fixtureRepo?.trim() || repo;
  const perDay = config.perDay ?? DEFAULT_LLM_CAPTCHA_REPORTS_PER_DAY;
  const now = config.now ?? (() => new Date());
  const log = config.logger ?? ((event, details) => console.info(`[fabric-guardian] ${event}`, details ?? {}));
  let day = "";
  let sent = 0;
  return ({ result, pageOrigin }) => {
    const today = now().toISOString().slice(0, 10);
    if (today !== day) {
      day = today;
      sent = 0;
    }
    if (sent >= perDay) {
      log("failure-report-skipped", { url: pageOrigin, reason: `daily limit ${perDay}` });
      return;
    }
    sent += 1;
    reportToGitHub(
      { enabled: true, token: config.token, repo, fixtureRepo, maxPerDay: perDay },
      { result, url: pageOrigin, model: config.model, build: BUILD.commit },
      config.fetch,
    ).then(
      (link) => log("failure-reported", { url: pageOrigin, link }),
      (error: unknown) => log("failure-report-failed", { url: pageOrigin, error: error instanceof Error ? error.message.slice(0, 300) : "Error" }),
    );
  };
}
