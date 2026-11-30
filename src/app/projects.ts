import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { InlineDocsMode, LLMConfig, OutputFormat } from "../models/index.js";
import { cacheDir, isRemoteRepo } from "../source/index.js";
import { defaultOutputDir } from "../config/index.js";
import { loadUserSettings } from "../config/user-settings.js";
import { listRuns, readRun } from "./runs.js";

/**
 * The projects DocAgent has documented, so the browser can list them and switch
 * between them. Stored in ~/.docagent/projects.json; never contains API keys.
 * Projects documented before this list existed are found from their run folders.
 */

export interface ProjectRecord {
  id: string;
  name: string;
  /** Folder path, or the git URL for remote repositories. */
  source: string;
  remote: boolean;
  branch?: string;
  outputRoot: string;
  /** The choices of the last run, reused by "Update now". */
  llm?: Omit<LLMConfig, "apiKey">;
  formats?: OutputFormat[];
  inlineDocs?: InlineDocsMode;
  addedAt: string;
  lastRunAt?: string;
}

export function projectId(source: string, branch?: string): string {
  const key = isRemoteRepo(source) ? `${source.replace(/\.git$/, "")}#${branch ?? ""}` : path.resolve(source);
  return createHash("sha256").update(key).digest("hex").slice(0, 12);
}

function registryPath(): string {
  return path.join(cacheDir(), "projects.json");
}

export async function loadProjects(): Promise<ProjectRecord[]> {
  try {
    const list = JSON.parse(await fsp.readFile(registryPath(), "utf-8")) as ProjectRecord[];
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

async function saveProjects(list: ProjectRecord[]): Promise<void> {
  await fsp.mkdir(path.dirname(registryPath()), { recursive: true });
  const tmp = `${registryPath()}.${process.pid}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(list, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
  await fsp.rename(tmp, registryPath());
}

/** Add or update a project (keyed by its source). Returns the stored record. */
export async function upsertProject(p: Omit<ProjectRecord, "id" | "addedAt"> & { addedAt?: string }): Promise<ProjectRecord> {
  const list = await loadProjects();
  const id = projectId(p.source, p.branch);
  const existing = list.find((x) => x.id === id);
  const { apiKey: _never, ...llm } = (p.llm ?? {}) as LLMConfig;
  const record: ProjectRecord = {
    ...existing,
    ...p,
    llm: p.llm ? llm : existing?.llm,
    id,
    addedAt: existing?.addedAt ?? p.addedAt ?? new Date().toISOString(),
  };
  await saveProjects([...list.filter((x) => x.id !== id), record]);
  return record;
}

export async function forgetProject(id: string): Promise<void> {
  await saveProjects((await loadProjects()).filter((x) => x.id !== id));
}

export async function getProject(id: string): Promise<ProjectRecord | undefined> {
  return (await listProjects()).find((p) => p.id === id);
}

/**
 * Registered projects plus any found in the output folders in use (from the
 * run.json of their newest run), so nothing documented earlier goes missing.
 */
export async function listProjects(): Promise<ProjectRecord[]> {
  const list = await loadProjects();
  const known = new Set(list.map((p) => p.id));
  const settings = loadUserSettings();
  const roots = new Set([defaultOutputDir(), ...(settings.outputRoot ? [settings.outputRoot] : []), ...list.map((p) => p.outputRoot)].map((r) => path.resolve(r)));
  const found: ProjectRecord[] = [];
  for (const root of roots) {
    const entries = await fsp.readdir(root, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const runs = await listRuns(path.join(root, e.name));
      const record = runs.length ? await readRun(runs.at(-1)!) : null;
      if (!record?.source) continue;
      const remote = isRemoteRepo(record.source);
      if (!remote && !fs.existsSync(record.source)) continue;
      const id = projectId(record.source, remote ? record.branch : undefined);
      if (known.has(id)) continue;
      known.add(id);
      found.push({ id, name: record.project, source: record.source, remote, branch: remote ? record.branch : undefined, outputRoot: root, addedAt: record.startedAt, lastRunAt: record.finishedAt ?? record.startedAt });
    }
  }
  if (found.length) await saveProjects([...list, ...found]).catch(() => undefined);
  return [...list, ...found];
}
