import { describe, expect, test } from "bun:test";
import { splitCommand } from "../apps/cli/src/cli";
import { compileScript } from "../apps/cli/src/run-script";

describe("fabric argument order", () => {
  test("the command is the first argument that is neither an option nor an option's value", () => {
    expect(splitCommand(["goto", "x"])).toEqual(["goto", ["x"]]);
    expect(splitCommand(["--name", "local", "goto", "x"])).toEqual(["goto", ["--name", "local", "x"]]);
    expect(splitCommand(["--json", "eval", "1"])).toEqual(["eval", ["--json", "1"]]);
    expect(splitCommand(["--tab=1", "eval", "1"])).toEqual(["eval", ["--tab=1", "1"]]);
    expect(splitCommand(["--profile", "eval", "tabs"])).toEqual(["tabs", ["--profile", "eval"]]);
    expect(splitCommand(["--help"])).toEqual(["help", ["--help"]]);
    expect(splitCommand(["--name", "x"])).toEqual(["help", ["--name", "x"]]);
    expect(splitCommand([])).toEqual(["help", []]);
    expect(splitCommand(["--", "eval"])).toEqual(["help", ["--", "eval"]]);
  });
});

describe("fabric run scripts", () => {
  const fake = { title: async () => "T" } as never;

  test("a TypeScript async body sees page, context, browser and args, and returns its result", async () => {
    const body = compileScript(`const title: string = await page.title();\nreturn { title, args, context, browser };`);
    expect(await body(fake, "ctx" as never, "br" as never, ["a"])).toEqual({ title: "T", args: ["a"], context: "ctx", browser: "br" });
  });

  test("no return gives undefined; dynamic import works; errors and syntax errors surface", async () => {
    expect(await compileScript("await page.title();")(fake, fake, fake, [])).toBeUndefined();
    expect(await compileScript(`const { join } = await import("node:path"); return join("a", "b");`)(fake, fake, fake, [])).toBe("a/b");
    await expect(compileScript("throw new Error('boom')")(fake, fake, fake, [])).rejects.toThrow("boom");
    expect(() => compileScript("return {")).toThrow();
  });
});
