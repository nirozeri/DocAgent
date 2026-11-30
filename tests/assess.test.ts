import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assessProject, choicesFromPlan } from "../src/app/assess.js";

let repo: string;
const saved = process.env["DOCAGENT_HOME"];
const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf-8", env: { ...process.env, DOCAGENT_HOOK: "1" } }).trim();
const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true }); fs.writeFileSync(path.join(repo, rel), text); };

beforeEach(() => {
  process.env["DOCAGENT_HOME"] = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-home-"));
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "docagent-assess-")));
  git("init", "-q", "-b", "main");
});
afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(process.env["DOCAGENT_HOME"]!, { recursive: true, force: true });
  process.env["DOCAGENT_HOME"] = saved;
});

describe("documentation review", () => {
  it("finds missing docs and plans DocAgent's part and the user's part", async () => {
    write("src/api.ts", [
      "/** Adds two numbers and returns their sum, used by the billing totals. */",
      "export function add(a: number, b: number): number { return a + b; }",
      "export function sub(a: number, b: number): number { return a - b; }",
      "export function mul(a: number, b: number): number { return a * b; }",
      "export class Ledger { total(): number { return 0; } }",
    ].join("\n"));
    write("src/api.test.ts", "export function testHelper() { return 1; }\n");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");

    const a = await assessProject(repo);
    expect(a.code.symbols).toBe(5); // the test file doesn't count
    expect(a.code.publicDocumented).toBe(1);
    expect(a.areas.ai.score).toBe(0);
    const ids = a.findings.map((f) => f.id);
    expect(ids).toEqual(expect.arrayContaining(["comments-low", "no-readme", "no-agents", "no-llms", "no-auto"]));
    expect(a.findings[0]!.severity).toBe("critical");

    const steps = a.plan.map((p) => `${p.who}:${p.id}`);
    expect(steps).toEqual(expect.arrayContaining(["docagent:map", "docagent:assistant", "docagent:comments", "docagent:auto", "docagent:readme", "you:readme-finish"]));
    const choices = choicesFromPlan(a.plan, a.plan.filter((p) => p.who === "docagent").map((p) => p.id));
    expect(choices).toMatchObject({ comments: "branch", keep: "commit" });
    expect(choices.outputs).toEqual(expect.arrayContaining(["assistant", "website", "markdown", "readme"]));
    expect(choicesFromPlan(a.plan, ["map"]).comments).toBe("off");
  });

  it("recognises a well-documented project", async () => {
    write("src/a.py", '"""Module."""\n\ndef total(items):\n    """Return the sum of items (a list of numbers)."""\n    return sum(items)\n');
    write("README.md", "# Thing\n\n## Overview\n\n" + "word ".repeat(200) + "\n\n## Getting started\n\n```bash\n# not a heading\nnpm i\n```\n");
    write("AGENTS.md", "# Agents\n");
    write("llms.txt", "# Thing\n");
    write("docs/guide.md", "# Guide\n");
    git("add", "-A");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");

    const a = await assessProject(repo);
    expect(a.docs.readme).toMatchObject({ hasOverview: true, hasUsage: true, commitsSince: 0 });
    expect(a.docs.readme!.sections).not.toContain("not a heading");
    expect(a.docs.aiFiles).toContain("AGENTS.md");
    expect(a.docs.docsFolder).toEqual({ path: "docs", pages: 1 });
    expect(a.findings.filter((f) => f.severity === "critical")).toEqual([]);
    expect(a.plan.some((p) => p.id === "assistant")).toBe(false);
  });
});
