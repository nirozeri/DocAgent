import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { LLMConfig } from "../models/index.js";
import { testConnection } from "../app/ai.js";
import { executeRun, prepareRun, rememberRun } from "../app/session.js";
import { findRunForCommit, projectFolder, pruneRuns } from "../app/runs.js";
import { acquireRunLock, appendLog, gitDir, loadAutoConfig, takePending, type AutoTrigger } from "./state.js";

const execFileAsync = promisify(execFile);

export interface AutoOutcome {
  status: "done" | "skipped" | "queued" | "failed";
  message: string;
  outputDir?: string;
}

/**
 * One automatic run, without any questions. Safe to call from a git hook or the
 * watcher at any moment: it skips what doesn't need documenting, never runs twice
 * at once (a run arriving during another is queued once), and logs every outcome.
 */
export async function runAuto(repoPath: string, trigger: AutoTrigger, opts: { onStatus?: (msg: string) => void } = {}): Promise<AutoOutcome> {
  const repo = path.resolve(repoPath);
  const config = await loadAutoConfig(repo);
  if (!config) return log(repo, trigger, { status: "skipped", message: "automatic updates aren't set up here (run `docagent auto on`)" });

  if (trigger === "commit") {
    const reason = await commitSkipReason(repo);
    if (reason) return log(repo, trigger, { status: "skipped", message: reason });
  }

  const release = await acquireRunLock(repo);
  if (!release) return log(repo, trigger, { status: "queued", message: "another run is in progress — it will run once more when it finishes" });

  let outcome: AutoOutcome = { status: "skipped", message: "nothing to do" };
  try {
    do {
      outcome = await runOnce(repo, trigger, config.llm as LLMConfig, config, opts);
      await log(repo, trigger, outcome);
      if (outcome.status === "failed") notify("DocAgent couldn't update the docs", outcome.message);
    } while (await takePending(repo));
  } finally {
    await release();
  }
  return outcome;
}

async function runOnce(
  repo: string,
  trigger: AutoTrigger,
  llm: LLMConfig,
  config: NonNullable<Awaited<ReturnType<typeof loadAutoConfig>>>,
  opts: { onStatus?: (msg: string) => void },
): Promise<AutoOutcome> {
  const projectDir = projectFolder(config.outputRoot, path.basename(repo));
  if (trigger === "commit") {
    const head = await gitText(repo, "rev-parse", "HEAD");
    const done = head ? await findRunForCommit(projectDir, head, llm) : null;
    if (done) return { status: "skipped", message: `commit ${head!.slice(0, 7)} is already documented`, outputDir: done };
  }

  if (llm.provider !== "none") {
    const problem = await testConnection(llm);
    if (problem) return { status: "failed", message: `the AI isn't available: ${problem.split("\n")[0]}` };
  }

  try {
    const prepared = await prepareRun({
      source: repo,
      llm,
      formats: config.formats,
      inlineDocs: trigger === "commit" && config.comments === "branch" ? "branch" : "off",
      rollingBranch: true,
      trigger,
      outputDir: config.outputRoot,
      quiet: true,
    }, { onStatus: opts.onStatus });
    if (prepared.plan.files === 0) return { status: "skipped", message: "no code to document" };

    const result = await executeRun(prepared);
    rememberRun(prepared, result, undefined, { saveChoices: false });
    if (prepared.folder.kind === "dated") await pruneRuns(prepared.folder.projectDir, config.keepRuns);

    if (result.status === "failed") return { status: "failed", message: result.errors[0]?.error ?? "unknown error", outputDir: prepared.config.outputDir };
    const parts = [`${prepared.plan.pendingAiRequests} AI requests`, result.duration];
    if (result.inlineDocs?.branch) parts.push(`comments on ${result.inlineDocs.branch}`);
    if (result.status === "completed-with-errors") parts.push(`${result.errors.length} files skipped`);
    return { status: "done", message: parts.join(" · "), outputDir: prepared.config.outputDir };
  } catch (error) {
    return { status: "failed", message: error instanceof Error ? error.message : String(error) };
  }
}

/** Commits that shouldn't start a run: DocAgent's own, and the middle of a rebase/merge/cherry-pick. */
export async function commitSkipReason(repo: string): Promise<string | null> {
  const dir = await gitDir(repo);
  if (!dir) return "not a git repository";
  for (const marker of ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "sequencer"]) {
    if (fs.existsSync(path.join(dir, marker))) return "a rebase, merge or cherry-pick is in progress — waiting for it to finish";
  }
  const branch = await gitText(repo, "rev-parse", "--abbrev-ref", "HEAD");
  if (branch?.startsWith("docagent/")) return "on a DocAgent docs branch";
  const message = await gitText(repo, "log", "-1", "--format=%B");
  if (message?.includes("[docagent]")) return "the commit was made by DocAgent";
  return null;
}

async function gitText(repo: string, ...args: string[]): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repo, ...args]);
    return stdout.trim() || null;
  } catch {
    return null;
  }
}

async function log(repo: string, trigger: AutoTrigger, outcome: AutoOutcome): Promise<AutoOutcome> {
  const where = outcome.outputDir ? `  → ${outcome.outputDir}` : "";
  await appendLog(repo, `${trigger.padEnd(6)} ${outcome.status.padEnd(7)} ${outcome.message}${where}`).catch(() => undefined);
  return outcome;
}

/** A desktop notification, where one is available. Best effort. */
function notify(title: string, body: string): void {
  const text = body.slice(0, 200);
  if (process.platform === "darwin") {
    execFile("osascript", ["-e", `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`], () => undefined);
  } else if (process.platform === "linux") {
    execFile("notify-send", [title, text], () => undefined);
  }
}
