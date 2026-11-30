import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { LLMConfig } from "../models/index.js";
import { aiLabel } from "../app/ai.js";
import { LATEST_LINK, WORKING_DIR, listRuns, projectFolder, readRun, type RunRecord } from "../app/runs.js";
import { repoSlug } from "../app/session.js";
import type { ProjectRecord } from "../app/projects.js";
import { docsStatus, loadAutoConfig, readLog } from "../auto/index.js";

/**
 * What the browser shows per project: one plain state, freshness, automatic
 * updates and the run history. Read-only.
 */

export type ProjectState = "running" | "queued" | "failed" | "paused" | "new" | "behind" | "current" | "documented" | "missing";

export interface RunRow {
  name: string;
  status: RunRecord["status"];
  trigger: string;
  commit?: string;
  branch?: string;
  ai: string;
  startedAt: string;
  finishedAt?: string;
  seconds?: number;
  aiRequests?: number;
  files?: number;
  hasSite: boolean;
  hasReadmeDraft: boolean;
}

export interface ProjectSummary {
  id: string;
  name: string;
  source: string;
  remote: boolean;
  branch?: string;
  outputRoot: string;
  projectDir: string;
  state: ProjectState;
  ai: string;
  auto: { commit: boolean; save: boolean; available: boolean };
  commitsBehind?: number;
  filesChanged?: number;
  latest?: RunRow;
  working?: RunRow;
  /** Oldest first, newest last (up to 24). */
  history: RunRow[];
  lastActivity?: string;
}

export interface ProjectDetail extends ProjectSummary {
  overview?: string;
  /** Whether the project already has a README.md (so saving a draft over it needs confirming). */
  hasReadme: boolean;
  log: string[];
  latestDir?: string;
  record: ProjectRecord;
}

export async function summarizeProject(p: ProjectRecord, opts: { runningHere?: boolean } = {}): Promise<ProjectSummary> {
  const projectDir = projectFolder(p.outputRoot, p.remote ? repoSlug(p.source) : path.basename(p.source));
  const missing = !p.remote && !fs.existsSync(p.source);
  const base = {
    id: p.id, name: p.name, source: p.source, remote: p.remote, branch: p.branch, outputRoot: p.outputRoot, projectDir,
    ai: aiLabel(p.llm as LLMConfig | undefined),
  };

  if (p.remote || missing) {
    const history = await historyOf(projectDir, 24);
    const latest = history.at(-1);
    const state: ProjectState = missing ? "missing" : opts.runningHere ? "running" : !latest ? "new" : runState(latest) ?? "documented";
    return { ...base, state, auto: { commit: false, save: false, available: false }, latest, history, lastActivity: latest?.finishedAt ?? latest?.startedAt };
  }

  const [status, auto] = await Promise.all([docsStatus(p.source, p.outputRoot, { history: 24 }), loadAutoConfig(p.source)]);
  const history = (await historyOf(projectDir, 24));
  const latest = status.latest ? await rowOf(status.latest.dir) : history.at(-1);
  const working = status.working ? await rowOf(status.working.dir) : undefined;
  let state: ProjectState;
  if (opts.runningHere || status.running) state = "running";
  else if (!latest) state = "new";
  else state = runState(latest) ?? (!status.isGit ? "documented" : (status.commitsBehind ?? 0) > 0 ? "behind" : "current");
  const times = [latest?.finishedAt ?? latest?.startedAt, working?.finishedAt].filter(Boolean).sort();
  return {
    ...base,
    ai: aiLabel((auto?.llm ?? p.llm) as LLMConfig | undefined),
    state,
    auto: { commit: status.hooks && Boolean(auto?.triggers.includes("commit")), save: Boolean(status.watcher), available: status.isGit },
    commitsBehind: status.commitsBehind,
    filesChanged: status.filesChanged,
    latest,
    working,
    history,
    lastActivity: times.at(-1),
  };
}

export async function projectDetail(p: ProjectRecord, opts: { runningHere?: boolean } = {}): Promise<ProjectDetail> {
  const summary = await summarizeProject(p, opts);
  const latestDir = summary.latest ? path.join(summary.projectDir, summary.latest.name) : undefined;
  let overview: string | undefined;
  if (latestDir) {
    try {
      const graph = JSON.parse(await fsp.readFile(path.join(latestDir, "knowledge.json"), "utf-8")) as { nodes?: Record<string, { doc?: { summary?: string } }> };
      overview = graph.nodes?.["solution"]?.doc?.summary;
    } catch { /* not there yet */ }
  }
  const hasReadme = !p.remote && fs.existsSync(path.join(p.source, "README.md"));
  return { ...summary, overview, hasReadme, log: p.remote ? [] : await readLog(p.source, 40), latestDir, record: p };
}

/** "failed" / "paused" for runs that didn't finish; undefined for finished ones. */
function runState(r: RunRow): ProjectState | undefined {
  if (r.status === "failed") return "failed";
  if (r.status === "paused" || r.status === "running") return "paused";
  return undefined;
}

async function historyOf(projectDir: string, n: number): Promise<RunRow[]> {
  const rows: RunRow[] = [];
  for (const dir of (await listRuns(projectDir)).slice(-n)) {
    const row = await rowOf(dir);
    if (row) rows.push(row);
  }
  return rows;
}

async function rowOf(dir: string): Promise<RunRow | undefined> {
  const r = await readRun(dir);
  if (!r) return undefined;
  const seconds = r.activeSeconds ?? (r.finishedAt ? Math.max(0, Math.round((Date.parse(r.finishedAt) - Date.parse(r.startedAt)) / 1000)) : undefined);
  return {
    name: path.basename(dir),
    status: r.status,
    trigger: r.trigger ?? "manual",
    commit: r.commit,
    branch: r.branch,
    ai: r.ai,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    seconds,
    aiRequests: r.aiRequests,
    files: r.files,
    hasSite: fs.existsSync(path.join(dir, "html", "index.html")),
    hasReadmeDraft: fs.existsSync(path.join(dir, "README.draft.md")),
  };
}

/** Resolve a run folder of a project by name ("latest", "working" or a dated name), refusing anything else. */
export async function runDir(projectDir: string, name: string): Promise<string | null> {
  if (name === LATEST_LINK) return fsp.realpath(path.join(projectDir, LATEST_LINK)).catch(() => null);
  if (name === WORKING_DIR) return fs.existsSync(path.join(projectDir, WORKING_DIR)) ? path.join(projectDir, WORKING_DIR) : null;
  const runs = await listRuns(projectDir);
  return runs.find((d) => path.basename(d) === name) ?? null;
}
