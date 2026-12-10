import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { InlineDocsMode, LLMConfig, OutputFormat } from "../models/index.js";
import { writeCiFiles, type CiFileResult, type CiTarget } from "./ci.js";
import { hooksLocation, installHooks, removeHooks, selfCommand } from "./hooks.js";
import { AUTO_DEFAULTS, autoStateDir, gitDir, loadAutoConfig, removeAutoConfig, saveAutoConfig, watcherPid, type AutoConfig, type AutoTrigger } from "./state.js";

export { runAuto, commitSkipReason, type AutoOutcome } from "./runner.js";
export { startWatcher } from "./watch.js";
export { docsStatus, type DocsStatus } from "./status.js";
export { writeCiFiles, renderCi, CI_TARGETS, ALL_CI_TARGETS, PACKAGE_SPEC_HINT, packageSpecProblem, type CiTarget } from "./ci.js";
export { loadAutoConfig, readLog, type AutoConfig, type AutoTrigger } from "./state.js";
export { hooksInstalled } from "./hooks.js";

export interface EnableRequest {
  triggers: AutoTrigger[];
  llm: LLMConfig;
  formats: OutputFormat[];
  comments?: "off" | "branch";
  outputRoot: string;
  keepRuns?: number;
  quietSeconds?: number;
}

export interface EnableResult {
  config: AutoConfig;
  hooks: string[];
  watcherPid?: number;
  /** Why a trigger couldn't be turned on (e.g. commits in a folder without git). */
  problems: string[];
  /** Good to know, nothing to fix (e.g. where the hooks went). */
  notes: string[];
}

/** What can keep this project's docs up to date: commit hooks need git; the watcher works anywhere. */
export async function availableTriggers(repoPath: string): Promise<Record<AutoTrigger, string | null>> {
  const isGit = Boolean(await gitDir(repoPath));
  return { commit: isGit ? null : "This folder isn't a git repository, so there are no commits to follow.", save: null };
}

/** Save the settings, install the hooks and/or start the background watcher. Replaces any earlier setup. */
export async function enableAuto(repoPath: string, req: EnableRequest): Promise<EnableResult> {
  const repo = path.resolve(repoPath);
  const problems: string[] = [];
  const notes: string[] = [];
  const allowed = await availableTriggers(repo);
  const triggers = req.triggers.filter((t) => {
    if (allowed[t]) problems.push(allowed[t]!);
    return !allowed[t];
  });
  const previous = await loadAutoConfig(repo);
  const { apiKey: _never, ...llm } = req.llm;
  const config: AutoConfig = {
    triggers,
    llm,
    formats: req.formats,
    comments: req.comments ?? "off",
    outputRoot: path.resolve(req.outputRoot),
    keepRuns: req.keepRuns ?? previous?.keepRuns ?? AUTO_DEFAULTS.keepRuns,
    quietSeconds: req.quietSeconds ?? previous?.quietSeconds ?? AUTO_DEFAULTS.quietSeconds,
  };
  if (req.llm.apiKey && !process.env[req.llm.apiKeyEnv ?? ""]) {
    problems.push(`Automatic runs can't use a pasted API key (it's never saved). Set ${req.llm.apiKeyEnv ?? "the API key environment variable"} in your shell profile so they can reach the AI.`);
  }
  await saveAutoConfig(repo, config);

  let hooks: string[] = [];
  if (triggers.includes("commit")) {
    hooks = await installHooks(repo);
    const { note } = await hooksLocation(repo);
    if (note) notes.push(note);
  } else if (await gitDir(repo)) {
    await removeHooks(repo);
  }
  let pid: number | undefined;
  await stopWatcher(repo);
  if (triggers.includes("save")) pid = startBackgroundWatcher(repo);
  return { config, hooks, watcherPid: pid, problems, notes };
}

/** Remove the hooks, stop the watcher and forget the settings. The docs and the log stay. */
export async function disableAuto(repoPath: string): Promise<{ hooks: string[]; stoppedWatcher: boolean }> {
  const repo = path.resolve(repoPath);
  const hooks = (await gitDir(repo)) ? await removeHooks(repo) : [];
  const stoppedWatcher = await stopWatcher(repo);
  await removeAutoConfig(repo);
  return { hooks, stoppedWatcher };
}

export interface FollowUpResult {
  triggers: AutoTrigger[];
  turnedOff: boolean;
  problems: string[];
  notes: string[];
  ciFiles: CiFileResult[];
}

/**
 * After a run from the setup screens: turn on (or off) the automatic updates
 * chosen there, and write the chosen CI files — using that run's AI and choices.
 */
export async function applyFollowUp(
  run: { repoPath: string; llm?: LLMConfig; formats: OutputFormat[]; inlineDocs: InlineDocsMode; outputRoot: string; branch?: string },
  choice: { triggers: AutoTrigger[]; ci: CiTarget[] },
): Promise<FollowUpResult> {
  const llm = run.llm ?? { provider: "none", model: "" };
  const result: FollowUpResult = { triggers: [], turnedOff: false, problems: [], notes: [], ciFiles: [] };
  if (choice.triggers.length) {
    const res = await enableAuto(run.repoPath, {
      triggers: choice.triggers,
      llm,
      formats: run.formats,
      comments: run.inlineDocs === "off" ? "off" : "branch",
      outputRoot: run.outputRoot,
    });
    result.triggers = res.config.triggers;
    result.problems.push(...res.problems);
    result.notes.push(...res.notes);
  } else if ((await loadAutoConfig(run.repoPath))?.triggers.length) {
    await disableAuto(run.repoPath);
    result.turnedOff = true;
  }
  if (choice.ci.length) {
    result.ciFiles = await writeCiFiles(run.repoPath, choice.ci, {
      llm,
      branch: run.branch && run.branch !== "HEAD" ? run.branch : "main",
      comments: run.inlineDocs !== "off",
    });
  }
  return result;
}

export function startBackgroundWatcher(repoPath: string): number | undefined {
  const [cmd, ...args] = selfCommand();
  const child = spawn(cmd!, [...args, "watch", path.resolve(repoPath), "--background"], {
    detached: true,
    stdio: "ignore",
    env: { ...process.env, DOCAGENT_HOOK: "1" },
  });
  child.unref();
  return child.pid;
}

export async function stopWatcher(repoPath: string): Promise<boolean> {
  const pid = await watcherPid(repoPath);
  if (!pid) return false;
  try { process.kill(pid, "SIGTERM"); } catch { return false; }
  const file = path.join(await autoStateDir(repoPath), "watch.pid");
  fs.rmSync(file, { force: true });
  return true;
}
