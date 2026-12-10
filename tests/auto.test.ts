import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { hookBlock, hooksLocation, installHooks, removeHooks } from "../src/auto/hooks.js";
import { acquireRunLock, autoStateDir, saveAutoConfig, takePending } from "../src/auto/state.js";
import { commitSkipReason, runAuto } from "../src/auto/runner.js";
import { ALL_CI_TARGETS, renderCi, writeCiFiles } from "../src/auto/ci.js";
import { applyFollowUp } from "../src/auto/index.js";
import { createSourceFilter } from "../src/discovery/index.js";
import { loadConfig } from "../src/config/index.js";
import { keepChoiceFor, keepTriggers } from "../src/app/session.js";

let repo: string;
let out: string;
const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8", env: { ...process.env, DOCAGENT_HOOK: "1" } }).trim();
const commit = (msg: string) => git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", msg);

beforeEach(() => {
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "docagent-auto-")));
  out = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-auto-out-"));
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.ts"), "export function f(x: number): number {\n  return x;\n}\n");
  git("add", "-A");
  commit("init");
});

afterEach(() => {
  fs.rmSync(repo, { recursive: true, force: true });
  fs.rmSync(out, { recursive: true, force: true });
});

describe("git hooks", () => {
  it("adds a marked block next to existing hook content, and removes only that block", async () => {
    const dir = (await hooksLocation(repo)).dir;
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "post-commit"), "#!/bin/sh\necho mine\n");
    await installHooks(repo, ["node", "cli.js"]);
    await installHooks(repo, ["node", "cli.js"]); // twice → still one block
    const text = fs.readFileSync(path.join(dir, "post-commit"), "utf-8");
    expect(text).toContain("echo mine");
    expect(text.match(/>>> docagent >>>/g)).toHaveLength(1);
    expect(fs.statSync(path.join(dir, "post-merge")).mode & 0o111).toBeTruthy();

    await removeHooks(repo);
    expect(fs.readFileSync(path.join(dir, "post-commit"), "utf-8")).toBe("#!/bin/sh\necho mine\n");
    expect(fs.existsSync(path.join(dir, "post-merge"))).toBe(false);
  });

  it("uses a hooks folder the repo sets itself (Husky)", async () => {
    git("config", "core.hooksPath", ".husky");
    expect((await hooksLocation(repo)).dir).toBe(path.join(repo, ".husky"));
  });

  it("runs in the background, and not for DocAgent's own git commands", () => {
    const block = hookBlock(repo, ["node", "it's.js"]);
    expect(block).toContain('if [ -z "$DOCAGENT_HOOK" ]');
    expect(block).toMatch(/nohup .* &\n/);
    expect(block).toContain(`'it'\\''s.js'`); // quoted safely
  });
});

describe("automatic runs", () => {
  const setUp = (triggers: Array<"commit" | "save"> = ["commit"]) =>
    saveAutoConfig(repo, { triggers, llm: { provider: "none", model: "" }, formats: ["knowledge", "agents-md"], comments: "off", outputRoot: out, keepRuns: 2, quietSeconds: 1 });

  it("documents a commit once, then skips the same commit", async () => {
    await setUp();
    const first = await runAuto(repo, "commit");
    expect(first.status).toBe("done");
    expect(fs.existsSync(path.join(first.outputDir!, "run.json"))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(first.outputDir!, "run.json"), "utf-8")).trigger).toBe("commit");
    expect((await runAuto(repo, "commit")).message).toMatch(/already documented/);
  });

  it("keeps only the newest runs", async () => {
    await setUp();
    for (let i = 0; i < 3; i++) {
      fs.appendFileSync(path.join(repo, "a.ts"), `// ${i}\n`);
      commit(`c${i}`);
      expect((await runAuto(repo, "commit")).status).toBe("done");
      await new Promise((r) => setTimeout(r, 1100)); // folder names have one-second resolution
    }
    const runs = fs.readdirSync(path.join(out, path.basename(repo))).filter((n) => /^\d{4}-/.test(n));
    expect(runs).toHaveLength(2);
  }, 30000);

  it("puts watcher runs in one working folder", async () => {
    await setUp(["save"]);
    const res = await runAuto(repo, "save");
    expect(res.outputDir).toBe(path.join(out, path.basename(repo), "working"));
  });

  it("queues a run that arrives while another is going", async () => {
    await setUp();
    const release = await acquireRunLock(repo);
    expect(release).toBeTruthy();
    expect((await runAuto(repo, "commit")).status).toBe("queued");
    expect(await takePending(repo)).toBe(true);
    await release!();
  });

  it("skips DocAgent's own commits and the middle of a rebase", async () => {
    fs.appendFileSync(path.join(repo, "a.ts"), "//\n");
    commit("docs: add AI-generated documentation [docagent]");
    expect(await commitSkipReason(repo)).toMatch(/made by DocAgent/);
    fs.mkdirSync(path.join(await autoStateDir(repo), "..", "rebase-merge"));
    expect(await commitSkipReason(repo)).toMatch(/rebase/);
  });

  it("does nothing until automatic updates are set up", async () => {
    expect((await runAuto(repo, "commit")).status).toBe("skipped");
  });

  it("turns triggers on and off from the setup screens", async () => {
    const run = { repoPath: repo, formats: ["knowledge" as const], inlineDocs: "off" as const, outputRoot: out };
    const on = await applyFollowUp(run, { triggers: ["commit"], ci: ["github"] });
    expect(on.triggers).toEqual(["commit"]);
    expect(on.ciFiles[0]?.file).toBe(".github/workflows/docagent.yml");
    const off = await applyFollowUp(run, { triggers: [], ci: [] });
    expect(off.turnedOff).toBe(true);
    expect(fs.existsSync(path.join((await hooksLocation(repo)).dir, "post-commit"))).toBe(false); // DocAgent made it, so it's gone
  });
});

describe("file watcher filter", () => {
  it("counts only files DocAgent documents", async () => {
    fs.writeFileSync(path.join(repo, ".gitignore"), "gen/\n");
    const isSource = await createSourceFilter(await loadConfig({ repoPath: repo }));
    expect(isSource("a.ts")).toBe(true);
    expect(isSource("src/deep/b.py")).toBe(true);
    expect(isSource("README.md")).toBe(false);
    expect(isSource("gen/x.ts")).toBe(false);
    expect(isSource("node_modules/p/index.js")).toBe(false);
  });
});

describe("CI files", () => {
  const llm = { provider: "bedrock", model: "global.anthropic.claude-sonnet-5-5", region: "us-east-1" };

  it("renders valid YAML for every YAML-based CI system", () => {
    for (const target of ALL_CI_TARGETS.filter((t) => t !== "jenkins")) {
      const doc = YAML.parseDocument(renderCi(target, { llm, comments: true }));
      expect(doc.errors, target).toEqual([]);
    }
    expect(renderCi("jenkins", { llm })).toContain("pipeline {");
  });

  it("installs DocAgent only from DOCAGENT_PACKAGE, never a guessed npm name", () => {
    for (const target of ALL_CI_TARGETS) {
      const text = renderCi(target, { llm });
      expect(text).toContain("DOCAGENT_PACKAGE:?");
      expect(text).not.toMatch(/npm install -g docagent\b/);
      // Installed the way tools/check-install.mjs verifies (git installs break with -g --prefix).
      expect(text, target).toContain("npm install --no-audit --no-fund");
      expect(text, target).not.toContain("npm install -g");
      expect(text, target).toContain(".docagent-tool/node_modules/.bin/docagent");
    }
  });

  it("runs the install and docs steps as plain shell lines", async () => {
    // The steps must work when a CI system runs each line in its own shell.
    const { ciScript } = await import("../src/auto/ci.js");
    const lines = ciScript({ llm });
    expect(lines[1]).toMatch(/^\(.*\)$/); // the cd stays inside a subshell
    expect(lines[2]).toMatch(/^"\$HOME\/\.docagent-tool\/node_modules\/\.bin\/docagent" \. /);
  });

  it("never overwrites existing files", async () => {
    fs.writeFileSync(path.join(repo, ".gitlab-ci.yml"), "mine: true\n");
    const res = await writeCiFiles(repo, ["gitlab", "github"], { llm });
    expect(fs.readFileSync(path.join(repo, ".gitlab-ci.yml"), "utf-8")).toBe("mine: true\n");
    expect(res.find((r) => r.target === "gitlab")).toMatchObject({ file: "ci/docagent.gitlab-ci.yml", status: "written" });
    expect((await writeCiFiles(repo, ["github"], { llm }))[0]!.status).toBe("exists");
  });
});

describe("keep-up-to-date choices", () => {
  it("maps choices to triggers and back", () => {
    expect(keepTriggers("both")).toEqual(["commit", "save"]);
    expect(keepTriggers("manual")).toEqual([]);
    expect(keepChoiceFor(["save"])).toBe("save");
    expect(keepChoiceFor(undefined)).toBe("manual");
  });
});
