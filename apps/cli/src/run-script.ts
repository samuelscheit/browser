import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import { evaluate, listPages, pickPage, type PageTarget } from "./actions";

export type ScriptBody = (page: Page, context: BrowserContext, browser: Browser, args: string[]) => Promise<unknown>;

/**
 * A `fabric run` script is the body of an async function (TypeScript or JavaScript) with `page`,
 * `context`, `browser` (Playwright) and `args` in scope; its return value is the result. Static
 * `import` is not available in a function body: use `await import("node:fs")`.
 */
export function compileScript(source: string): ScriptBody {
  // Without deadCodeElimination: false the transpiler drops the unused function expression.
  const code = new Bun.Transpiler({ loader: "ts", deadCodeElimination: false }).transformSync(`(async (page, context, browser, args) => {\n${source}\n});`);
  return (0, eval)(code) as ScriptBody;
}

const MARK = "__fabricRunTab";

/**
 * Playwright's `Page` does not expose its target id, so the chosen tab is marked over fabric's own
 * CDP connection with a one-off value, and the Playwright page carrying it is the tab. Only pages
 * at the tab's URL are asked, so other tabs (possibly busy or throttled) are left alone.
 */
async function pageFor(port: number, browser: Browser, target: PageTarget): Promise<Page> {
  const nonce = crypto.randomUUID();
  await evaluate(port, `window.${MARK} = ${JSON.stringify(nonce)}`, { tab: target.targetId });
  const pages = browser.contexts().flatMap((context) => context.pages());
  const sameUrl = pages.filter((page) => page.url() === target.url);
  for (const page of sameUrl.length ? sameUrl : pages) {
    const marked = await page.evaluate(`window.${MARK}`).catch(() => undefined);
    if (marked !== nonce) continue;
    await page.evaluate(`delete window.${MARK}`);
    return page;
  }
  throw new Error(`tab ${target.targetId.slice(0, 8)} is not reachable from Playwright`);
}

/**
 * Runs `source` against the endpoint on `port` with Playwright, on the tab the quick actions use
 * (`--tab`, else the most recent agent tab, else a new one) and returns its result.
 *
 * The Playwright connection is left open on purpose: `browser.close()` would send `Browser.close`,
 * on which fabric's endpoint closes every tab this client opened, including the agent tab later
 * `goto`/`eval` calls continue in. The CLI exits the process instead, which only detaches.
 */
export async function runScript(port: number, source: string, options: { tab?: string; args?: string[] } = {}): Promise<unknown> {
  const body = compileScript(source);
  const target = pickPage(await listPages(port), options.tab);
  if (!target && options.tab !== undefined) throw new Error(`no tab ${options.tab}; run \`fabric tabs\``);
  if (target && options.tab !== undefined) await fetch(`http://127.0.0.1:${port}/json/activate/${target.targetId}`);
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 90_000 });
  const context = browser.contexts()[0] ?? await browser.newContext();
  const page = target ? await pageFor(port, browser, target) : await context.newPage();
  return body(page, page.context(), browser, options.args ?? []);
}
