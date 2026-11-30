import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { forgetProject, listProjects, loadProjects, projectId, upsertProject } from "../src/app/projects.js";
import { writeRun } from "../src/app/runs.js";
import { summarizeProject, runDir } from "../src/ui/projects.js";

let home: string;
let repo: string;
let out: string;
const saved = process.env["DOCAGENT_HOME"];
const git = (...a: string[]) => execFileSync("git", ["-C", repo, ...a], { encoding: "utf-8", env: { ...process.env, DOCAGENT_HOOK: "1" } }).trim();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-home-"));
  process.env["DOCAGENT_HOME"] = home;
  repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "docagent-proj-")));
  out = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-proj-out-"));
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(repo, "a.ts"), "export const a = 1;\n");
  git("add", "-A");
  git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
});
afterEach(() => {
  process.env["DOCAGENT_HOME"] = saved;
  for (const d of [home, repo, out]) fs.rmSync(d, { recursive: true, force: true });
});

async function addRun(name: string, status: "completed" | "failed" | "paused", commit = git("rev-parse", "HEAD")) {
  const dir = path.join(out, path.basename(repo), name);
  await writeRun(dir, { project: path.basename(repo), source: repo, branch: "main", commit, ai: "No AI", startedAt: "2026-10-25T10:00:00Z", finishedAt: "2026-10-25T10:01:30Z", status });
  return dir;
}

describe("project list", () => {
  it("keeps one record per project and never stores API keys", async () => {
    await upsertProject({ name: "a", source: repo, remote: false, outputRoot: out, llm: { provider: "anthropic", model: "m", apiKey: "secret" } as never });
    await upsertProject({ name: "a", source: repo, remote: false, outputRoot: out, lastRunAt: "2026-10-25T00:00:00Z" });
    const list = await loadProjects();
    expect(list).toHaveLength(1);
    expect(JSON.stringify(list)).not.toContain("secret");
    expect(list[0]!.llm?.model).toBe("m"); // earlier choices kept
    await forgetProject(list[0]!.id);
    expect(await loadProjects()).toHaveLength(0);
  });

  it("finds projects documented before the list existed, from their run folders", async () => {
    await upsertProject({ name: "other", source: os.tmpdir(), remote: false, outputRoot: out });
    await addRun("2026-10-25_100000_main-0000000_no-ai", "completed");
    const found = await listProjects();
    expect(found.map((p) => p.id)).toContain(projectId(repo));
  });
});

describe("project state", () => {
  const rec = () => ({ id: projectId(repo), name: "p", source: repo, remote: false, outputRoot: out, addedAt: "" });

  it("is new, then up to date, then behind after a commit", async () => {
    expect((await summarizeProject(rec())).state).toBe("new");
    await addRun("2026-10-25_100000_main-x_no-ai", "completed");
    const current = await summarizeProject(rec());
    expect(current.state).toBe("current");
    expect(current.latest?.seconds).toBe(90);
    fs.appendFileSync(path.join(repo, "a.ts"), "//\n");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "more");
    const behind = await summarizeProject(rec());
    expect(behind.state).toBe("behind");
    expect(behind.commitsBehind).toBe(1);
  });

  it("reports unfinished runs, and running when this window is running it", async () => {
    await addRun("2026-10-25_100000_main-x_no-ai", "failed");
    expect((await summarizeProject(rec())).state).toBe("failed");
    await addRun("2026-10-25_110000_main-x_no-ai", "paused");
    expect((await summarizeProject(rec())).state).toBe("paused");
    expect((await summarizeProject(rec(), { runningHere: true })).state).toBe("running");
  });

  it("only resolves run folders that belong to the project", async () => {
    const dir = await addRun("2026-10-25_100000_main-x_no-ai", "completed");
    const projectDir = path.dirname(dir);
    expect(await runDir(projectDir, "2026-10-25_100000_main-x_no-ai")).toBe(dir);
    expect(await runDir(projectDir, "../../etc")).toBeNull();
    expect(await runDir(projectDir, "working")).toBeNull();
  });
});
