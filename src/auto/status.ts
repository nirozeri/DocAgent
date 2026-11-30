import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { LATEST_LINK, WORKING_DIR, listRuns, projectFolder, readRun, type RunRecord } from "../app/runs.js";
import { defaultOutputDir } from "../config/index.js";
import { loadUserSettings } from "../config/user-settings.js";
import { hooksInstalled } from "./hooks.js";
import { gitDir, loadAutoConfig, readLog, runningPid, watcherPid, type AutoConfig } from "./state.js";

const execFileAsync = promisify(execFile);

export interface RunSummary extends RunRecord {
  dir: string;
}

export interface DocsStatus {
  repoPath: string;
  isGit: boolean;
  auto: AutoConfig | null;
  hooks: boolean;
  watcher: number | null;
  running: number | null;
  /** The newest finished run (what `latest` points at). */
  latest?: RunSummary;
  /** The watcher's always-current docs, if any. */
  working?: RunSummary;
  recent: RunSummary[];
  /** Commits made since the newest finished run (git only). */
  commitsBehind?: number;
  /** Source files changed since the newest finished run, committed or not (git only). */
  filesChanged?: number;
  upToDate: boolean;
  log: string[];
}

/** Are the docs up to date, and what will keep them that way? Read-only. */
export async function docsStatus(repoPath: string, outputRoot?: string, opts: { history?: number } = {}): Promise<DocsStatus> {
  const repo = path.resolve(repoPath);
  const auto = await loadAutoConfig(repo);
  const root = outputRoot ?? auto?.outputRoot ?? loadUserSettings().outputRoot ?? defaultOutputDir();
  const projectDir = projectFolder(root, path.basename(repo));
  const isGit = Boolean(await gitDir(repo));

  const runs = await listRuns(projectDir);
  const recent: RunSummary[] = [];
  for (const dir of runs.slice(-(opts.history ?? 5)).reverse()) {
    const record = await readRun(dir);
    if (record) recent.push({ ...record, dir });
  }
  const latestDir = await fsp.realpath(path.join(projectDir, LATEST_LINK)).catch(() => runs.at(-1));
  const latestRecord = latestDir ? await readRun(latestDir) : null;
  const latest = latestRecord && latestDir ? { ...latestRecord, dir: latestDir } : undefined;
  const workingDir = path.join(projectDir, WORKING_DIR);
  const workingRecord = await readRun(workingDir);

  let commitsBehind: number | undefined;
  let filesChanged: number | undefined;
  if (isGit && latest?.commit) {
    commitsBehind = Number(await git(repo, "rev-list", "--count", `${latest.commit}..HEAD`)) || 0;
    const names = (await git(repo, "diff", "--name-only", latest.commit)) ?? "";
    filesChanged = names.split("\n").filter(Boolean).length;
  }
  const finished = latest?.status === "completed" || latest?.status === "completed-with-errors";

  return {
    repoPath: repo,
    isGit,
    auto,
    hooks: isGit && await hooksInstalled(repo),
    watcher: await watcherPid(repo),
    running: await runningPid(repo),
    latest,
    working: workingRecord ? { ...workingRecord, dir: workingDir } : undefined,
    recent,
    commitsBehind,
    filesChanged,
    upToDate: Boolean(finished && (commitsBehind ?? 0) === 0),
    log: await readLog(repo, 8),
  };
}

async function git(repo: string, ...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repo, ...args]);
    return stdout.trim();
  } catch {
    return null;
  }
}
