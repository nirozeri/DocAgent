import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { aiSlug, chooseRunFolder, listRuns, markLatest, runFolderName, writeRun, type RunRecord } from "../src/app/runs.js";

describe("run folders", () => {
  let root: string;
  const sonnet = { provider: "bedrock", model: "global.anthropic.claude-sonnet-5-5" };
  const meta = { branch: "feature/login", commit: "a1b2c3d4e5f6", llm: sonnet };
  const at = (h: number, m = 0) => new Date(2026, 9, 25, h, m);
  const record = (status: RunRecord["status"]): RunRecord => ({ project: "app", source: "/x", ai: "Claude", startedAt: "", status });

  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-runs-")); });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  async function finishedRun(name: string, status: RunRecord["status"]): Promise<string> {
    const dir = path.join(root, "app", name);
    await writeRun(dir, record(status));
    fs.writeFileSync(path.join(dir, "knowledge.json"), "{}");
    return dir;
  }

  it("names runs by date, branch, commit and AI", () => {
    expect(runFolderName(meta, at(21, 47))).toBe("2026-10-25_214700_feature-login-a1b2c3d_claude-sonnet-5-5");
    expect(runFolderName({}, at(9, 5))).toBe("2026-10-25_090500_no-git_no-ai");
    expect(aiSlug({ provider: "ollama", model: "qwen2.5-coder:7b" })).toBe("qwen2.5-coder-7b");
  });

  it("starts a new folder and reuses the newest finished run", async () => {
    const old = await finishedRun("2026-10-24_1000_main-0000000_claude-sonnet-5-5", "completed");
    const f = await chooseRunFolder(root, "app", meta, { now: at(21, 47) });
    expect(f.continuing).toBe(false);
    expect(path.basename(f.dir)).toBe("2026-10-25_214700_feature-login-a1b2c3d_claude-sonnet-5-5");
    expect(f.previousDir).toBe(old);
  });

  it("continues an unfinished run with the same AI in its own folder", async () => {
    const paused = await finishedRun("2026-10-25_2100_feature-login-a1b2c3d_claude-sonnet-5-5", "paused");
    const f = await chooseRunFolder(root, "app", meta, { now: at(21, 47) });
    expect(f).toMatchObject({ dir: paused, previousDir: paused, continuing: true });
  });

  it("starts fresh when asked, or when the AI changed", async () => {
    await finishedRun("2026-10-25_2100_feature-login-a1b2c3d_claude-sonnet-5-5", "paused");
    expect((await chooseRunFolder(root, "app", meta, { fresh: true, now: at(21, 47) })).previousDir).toBeUndefined();
    const other = await chooseRunFolder(root, "app", { ...meta, llm: { provider: "ollama", model: "qwen2.5-coder:7b" } }, { now: at(21, 47) });
    expect(other.continuing).toBe(false);
  });

  it("never reuses a folder name and points latest at the newest run", async () => {
    await finishedRun("2026-10-25_214700_feature-login-a1b2c3d_claude-sonnet-5-5", "completed");
    const f = await chooseRunFolder(root, "app", meta, { now: at(21, 47) });
    expect(path.basename(f.dir)).toBe("2026-10-25_214700_feature-login-a1b2c3d_claude-sonnet-5-5-2");
    fs.mkdirSync(f.dir);
    await markLatest(f);
    expect(fs.realpathSync(path.join(root, "app", "latest"))).toBe(fs.realpathSync(f.dir));
    expect((await listRuns(path.join(root, "app"))).map((d) => path.basename(d))).toHaveLength(2);
  });
});
