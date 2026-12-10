import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { LLMConfig } from "../models/index.js";
import { CODEX_DEFAULT_MODEL, codexSetup } from "../llm/codex.js";
import { PROVIDER_DEFAULTS, type ProviderName } from "../llm/index.js";

/**
 * Every run gets its own folder, named so it can be traced at a glance:
 *
 *   <output folder>/<project>/2026-10-25_214730_main-a1b2c3d_claude-sonnet-5-5/
 *   <output folder>/<project>/latest  →  the newest run
 *   <output folder>/<project>/working/   the file watcher's always-current docs (one folder, updated in place)
 *
 * Each run folder holds a run.json saying what was documented (source, branch,
 * commit), with which AI, when, and how it ended. A paused or interrupted run is
 * continued in its own folder; a new run reuses the newest run's docs for code
 * that hasn't changed.
 */

export const RUN_FILE = "run.json";
export const LATEST_LINK = "latest";
export const WORKING_DIR = "working";

/** What started a run. */
export type RunTrigger = "manual" | "commit" | "save" | "ci";

export interface RunRecord {
  project: string;
  source: string;
  branch?: string;
  commit?: string;
  ai: string;
  model?: string;
  startedAt: string;
  finishedAt?: string;
  status: "running" | "completed" | "completed-with-errors" | "paused" | "failed";
  trigger?: RunTrigger;
  /** Source files read, and AI requests planned (unchanged code is reused, so this can be 0). */
  files?: number;
  aiRequests?: number;
  /** Seconds actually spent working, across pauses (a continued run keeps its first startedAt). */
  activeSeconds?: number;
  /** The earlier run whose docs were reused for unchanged code. */
  reusedFrom?: string;
}

export interface RunFolder {
  /** Where this run writes. */
  dir: string;
  /** The project's folder (holds all its runs and the `latest` link). */
  projectDir: string;
  /** The run to reuse docs from (the same folder when continuing a paused run). */
  previousDir?: string;
  /** True when continuing an unfinished run in its own folder. */
  continuing: boolean;
  /** "dated" → a folder per run · "working" → the watcher's folder, updated in place. */
  kind: "dated" | "working";
}

/** "2026-10-25_214730_main-a1b2c3d_claude-sonnet-5-5" — seconds included so runs sort by time even within a minute. */
export function runFolderName(meta: { branch?: string; commit?: string; llm?: LLMConfig }, now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  const when = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}_${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const code = meta.commit ? `${slug(meta.branch ?? "detached")}-${meta.commit.slice(0, 7)}` : "no-git";
  return `${when}_${code}_${aiSlug(meta.llm)}`;
}

export function aiSlug(llm?: LLMConfig): string {
  if (!llm || llm.provider === "none") return "no-ai";
  if (llm.provider === "codex") {
    const model = !llm.model || llm.model === CODEX_DEFAULT_MODEL ? codexSetup().model : llm.model;
    return slug(`codex-${model ?? ""}`).replace(/-$/, "");
  }
  const model = llm.model || PROVIDER_DEFAULTS[llm.provider as ProviderName]?.model || llm.provider;
  // "global.anthropic.claude-sonnet-5-5" → "claude-sonnet-5-5"; "qwen2.5-coder:7b" → "qwen2.5-coder-7b"
  return slug(model.replace(/^(global|us|eu|apac)\.anthropic\./, "").replace(/^anthropic\./, "")) || llm.provider;
}

function slug(s: string): string {
  return s.replace(/[^A-Za-z0-9.]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
}

/**
 * Pick the folder for a new run. Continues the newest run if it didn't finish and
 * used the same AI (unless `fresh`); otherwise starts a new folder.
 */
export async function chooseRunFolder(
  root: string,
  project: string,
  meta: { branch?: string; commit?: string; llm?: LLMConfig },
  opts: { fresh?: boolean; now?: Date; working?: boolean } = {},
): Promise<RunFolder> {
  const projectDir = projectFolder(root, project);
  const newest = (await listRuns(projectDir)).at(-1);
  const name = runFolderName(meta, opts.now);

  if (opts.working) {
    const dir = path.join(projectDir, WORKING_DIR);
    const previousDir = opts.fresh ? undefined : fs.existsSync(path.join(dir, "knowledge.json")) ? dir : newest;
    return { dir, projectDir, previousDir, continuing: previousDir === dir, kind: "working" };
  }

  if (newest && !opts.fresh) {
    const record = await readRun(newest);
    const unfinished = !record || record.status === "running" || record.status === "paused" || record.status === "failed";
    const sameAi = path.basename(newest).endsWith(`_${aiSlug(meta.llm)}`);
    if (unfinished && sameAi && fs.existsSync(path.join(newest, "knowledge.json"))) {
      return { dir: newest, projectDir, previousDir: newest, continuing: true, kind: "dated" };
    }
  }
  return { dir: await uniqueDir(path.join(projectDir, name)), projectDir, previousDir: opts.fresh ? undefined : newest, continuing: false, kind: "dated" };
}

export function projectFolder(root: string, project: string): string {
  return path.join(path.resolve(root), slug(project) || "project");
}

/** A finished run of this commit with this AI, if there is one (so the same commit isn't documented twice). */
export async function findRunForCommit(projectDir: string, commit: string, llm?: LLMConfig): Promise<string | null> {
  for (const dir of (await listRuns(projectDir)).reverse()) {
    if (!path.basename(dir).endsWith(`_${aiSlug(llm)}`)) continue;
    const record = await readRun(dir);
    if (record?.commit === commit && (record.status === "completed" || record.status === "completed-with-errors")) return dir;
  }
  return null;
}

/** Delete the oldest dated runs beyond `keep`. The run `latest` points at is always kept. */
export async function pruneRuns(projectDir: string, keep: number): Promise<string[]> {
  if (keep <= 0) return [];
  const runs = await listRuns(projectDir);
  const latest = await fsp.realpath(path.join(projectDir, LATEST_LINK)).catch(() => null);
  const removed: string[] = [];
  for (const dir of runs.slice(0, Math.max(0, runs.length - keep))) {
    if (latest && (await fsp.realpath(dir).catch(() => dir)) === latest) continue;
    await fsp.rm(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/** Run folders of a project, oldest first (their names start with the date). */
export async function listRuns(projectDir: string): Promise<string[]> {
  const entries = await fsp.readdir(projectDir, { withFileTypes: true }).catch(() => []);
  return entries
    .filter((e) => e.isDirectory() && /^\d{4}-\d{2}-\d{2}_\d{4}/.test(e.name))
    .map((e) => e.name)
    .sort()
    .map((n) => path.join(projectDir, n));
}

export async function readRun(dir: string): Promise<RunRecord | null> {
  try {
    return JSON.parse(await fsp.readFile(path.join(dir, RUN_FILE), "utf-8")) as RunRecord;
  } catch {
    return null;
  }
}

export async function writeRun(dir: string, record: RunRecord): Promise<void> {
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, RUN_FILE), JSON.stringify(record, null, 2) + "\n", "utf-8");
}

/** Point `<project>/latest` at this run. Best effort — some file systems don't allow links. */
export async function markLatest(folder: RunFolder): Promise<void> {
  const link = path.join(folder.projectDir, LATEST_LINK);
  try {
    await fsp.rm(link, { force: true, recursive: false }).catch(() => undefined);
    if (process.platform === "win32") await fsp.symlink(folder.dir, link, "junction");
    else await fsp.symlink(path.basename(folder.dir), link, "dir");
  } catch {
    // the dated folders are still there to find
  }
}

async function uniqueDir(base: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}
