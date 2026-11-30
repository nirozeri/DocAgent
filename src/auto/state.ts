import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { LLMConfig, OutputFormat } from "../models/index.js";
import { cacheDir } from "../source/index.js";

const execFileAsync = promisify(execFile);

/**
 * Per-project state for automatic runs. For a git repo it lives in
 * `.git/docagent/` (per clone, never committed, next to the hooks that use it);
 * otherwise in `~/.docagent/auto/<project>-<hash>/`.
 *
 *   auto.json   what to run (AI, formats, output folder…) — never contains API keys
 *   auto.log    one line per automatic run
 *   run.lock    the run in progress (pid)
 *   pending     more changes arrived during a run → run once more when it ends
 *   watch.pid   the background file watcher
 */

export type AutoTrigger = "commit" | "save";

export interface AutoConfig {
  triggers: AutoTrigger[];
  llm: Omit<LLMConfig, "apiKey">;
  formats: OutputFormat[];
  /** Code comments for commit runs: "off", or "branch" → one rolling branch docagent/docs-<branch>. The watcher never edits code. */
  comments: "off" | "branch";
  outputRoot: string;
  /** Dated runs to keep per project (older ones are deleted). 0 keeps everything. */
  keepRuns: number;
  /** Seconds without file changes before the watcher starts a run. */
  quietSeconds: number;
}

export const AUTO_DEFAULTS = { keepRuns: 20, quietSeconds: 30 };

export async function gitDir(repoPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoPath, "rev-parse", "--absolute-git-dir"]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function autoStateDir(repoPath: string): Promise<string> {
  const git = await gitDir(repoPath);
  if (git) return path.join(git, "docagent");
  const full = path.resolve(repoPath);
  const hash = createHash("sha256").update(full).digest("hex").slice(0, 8);
  return path.join(cacheDir(), "auto", `${path.basename(full)}-${hash}`);
}

export async function loadAutoConfig(repoPath: string): Promise<AutoConfig | null> {
  try {
    const raw = JSON.parse(await fsp.readFile(path.join(await autoStateDir(repoPath), "auto.json"), "utf-8")) as AutoConfig;
    return { ...AUTO_DEFAULTS, ...raw, triggers: raw.triggers ?? [] };
  } catch {
    return null;
  }
}

export async function saveAutoConfig(repoPath: string, config: AutoConfig): Promise<void> {
  const dir = await autoStateDir(repoPath);
  await fsp.mkdir(dir, { recursive: true });
  const { apiKey: _never, ...llm } = config.llm as LLMConfig;
  await fsp.writeFile(path.join(dir, "auto.json"), JSON.stringify({ ...config, llm }, null, 2) + "\n", { encoding: "utf-8", mode: 0o600 });
}

export async function removeAutoConfig(repoPath: string): Promise<void> {
  await fsp.rm(path.join(await autoStateDir(repoPath), "auto.json"), { force: true });
}

// ─── Log ─────────────────────────────────────────────────────────────────────

export async function appendLog(repoPath: string, line: string): Promise<void> {
  const dir = await autoStateDir(repoPath);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.appendFile(path.join(dir, "auto.log"), `${new Date().toISOString()}  ${line}\n`, "utf-8");
}

export async function readLog(repoPath: string, lines = 10): Promise<string[]> {
  try {
    const text = await fsp.readFile(path.join(await autoStateDir(repoPath), "auto.log"), "utf-8");
    return text.trimEnd().split("\n").slice(-lines);
  } catch {
    return [];
  }
}

// ─── One run at a time ───────────────────────────────────────────────────────

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Take the project's run lock. Returns a release function, or null when another
 * live run holds it — in that case a "pending" mark is left so that run goes once more.
 */
export async function acquireRunLock(repoPath: string): Promise<(() => Promise<void>) | null> {
  const dir = await autoStateDir(repoPath);
  await fsp.mkdir(dir, { recursive: true });
  const lock = path.join(dir, "run.lock");
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await fsp.writeFile(lock, String(process.pid), { flag: "wx" });
      return async () => { await fsp.rm(lock, { force: true }); };
    } catch {
      const holder = Number(await fsp.readFile(lock, "utf-8").catch(() => ""));
      if (holder && pidAlive(holder)) {
        await fsp.writeFile(path.join(dir, "pending"), new Date().toISOString());
        return null;
      }
      await fsp.rm(lock, { force: true }); // left behind by a run that crashed
    }
  }
  return null;
}

/** True (and cleared) when changes arrived while the last run was going. */
export async function takePending(repoPath: string): Promise<boolean> {
  const file = path.join(await autoStateDir(repoPath), "pending");
  if (!fs.existsSync(file)) return false;
  await fsp.rm(file, { force: true });
  return true;
}

export async function runningPid(repoPath: string): Promise<number | null> {
  const pid = Number(await fsp.readFile(path.join(await autoStateDir(repoPath), "run.lock"), "utf-8").catch(() => ""));
  return pid && pidAlive(pid) ? pid : null;
}

export async function watcherPid(repoPath: string): Promise<number | null> {
  const pid = Number(await fsp.readFile(path.join(await autoStateDir(repoPath), "watch.pid"), "utf-8").catch(() => ""));
  return pid && pidAlive(pid) ? pid : null;
}
