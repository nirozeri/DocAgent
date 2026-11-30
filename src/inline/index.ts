import { execFile } from "node:child_process";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { KnowledgeGraph, KnowledgeNode, Language } from "../models/index.js";
import { applyDocsToSource } from "./apply.js";

export { applyDocsToSource } from "./apply.js";
export { renderDocComment } from "./render.js";

const execFileAsync = promisify(execFile);

export interface InlineDocsOptions {
  /** Absolute repo root (a git repo, or a directory inside one; any folder for "direct"). */
  repoPath: string;
  /** "branch" (default) → commit on a new branch, the working tree untouched · "direct" → edit the working files, nothing committed. */
  mode?: "branch" | "direct";
  /**
   * For "direct": file contents as they were when the docs were made (repo-relative path → content).
   * Files that changed since are skipped, because the comment positions would be wrong.
   */
  expected?: Map<string, string>;
  /** Default `docagent/docs-YYYYMMDD-HHmm`. */
  branchName?: string;
  /** Move `branchName` to the new docs commit if it exists, instead of picking a new name (one rolling branch). */
  replaceBranch?: boolean;
  /** Extra files to add to the commit (repo-relative). Existing files are kept unless overwrite=true. */
  extraFiles?: Array<{ path: string; content: string; overwrite?: boolean }>;
  commitMessage?: string;
  /** Compute edits against the working tree and report them; don't touch git. */
  dryRun?: boolean;
}

export interface InlineDocsResult {
  mode: "branch" | "direct";
  branch?: string;
  commit?: string;
  worktreePath?: string;
  filesModified: string[];
  /** Files skipped because they changed (branch: working copy differs from HEAD · direct: changed during the run). */
  filesSkippedChanged: string[];
  symbolsDocumented: number;
  symbolsSkippedExisting: number;
  skippedReason?: string;
}

/**
 * Write the graph's generated docs into source files as native doc comments.
 * "branch" commits them on a new branch via a temporary git worktree, so the
 * user's working tree and current branch are never touched; "direct" edits the
 * working files and leaves reviewing and committing to the user.
 */
export async function writeInlineDocs(graph: KnowledgeGraph, opts: InlineDocsOptions): Promise<InlineDocsResult> {
  const mode = opts.mode ?? "branch";
  const result: InlineDocsResult = { mode, filesModified: [], filesSkippedChanged: [], symbolsDocumented: 0, symbolsSkippedExisting: 0 };
  const byFile = groupNodesByFile(graph);

  if (opts.dryRun) {
    for (const [file, { language, nodes }] of byFile) {
      const original = await fsp.readFile(path.join(opts.repoPath, file), "utf-8").catch(() => null);
      if (original === null) continue;
      tally(result, file, original, applyDocsToSource(original, language, nodes));
    }
    return result;
  }

  if (mode === "direct") return writeDirect(byFile, opts, result);

  const top = await git(opts.repoPath, "rev-parse", "--show-toplevel").catch(() => null);
  if (!top) return { ...result, skippedReason: "not a git repository" };
  if (!(await git(opts.repoPath, "rev-parse", "--verify", "--quiet", "HEAD").catch(() => null))) {
    return { ...result, skippedReason: "repository has no commits" };
  }

  const prefix = path.relative(await fsp.realpath(top), await fsp.realpath(opts.repoPath));
  const branch = opts.replaceBranch && opts.branchName ? opts.branchName : await uniqueBranchName(opts.repoPath, opts.branchName ?? defaultBranchName());

  const tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-wt-"));
  const worktree = path.join(tmpRoot, "wt");
  let committed = false;

  try {
    // A rolling branch is only moved once the new docs commit exists, so a run with nothing to add keeps the old one.
    if (opts.replaceBranch) await git(opts.repoPath, "worktree", "add", "--quiet", "--detach", worktree, "HEAD");
    else await git(opts.repoPath, "worktree", "add", "--quiet", "-b", branch, worktree, "HEAD");
    const base = path.join(worktree, prefix);

    for (const [file, { language, nodes }] of byFile) {
      const headCopy = await fsp.readFile(path.join(base, file), "utf-8").catch(() => null);
      if (headCopy === null) continue; // untracked in HEAD
      const workingCopy = await fsp.readFile(path.join(opts.repoPath, file), "utf-8").catch(() => null);
      if (workingCopy !== headCopy) {
        result.filesSkippedChanged.push(file);
        continue;
      }
      const applied = applyDocsToSource(headCopy, language, nodes);
      if (tally(result, file, headCopy, applied)) {
        await fsp.writeFile(path.join(base, file), applied.source, "utf-8");
      }
    }

    for (const extra of opts.extraFiles ?? []) {
      const target = path.join(base, extra.path);
      if (!extra.overwrite && (await exists(target))) continue;
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await fsp.writeFile(target, extra.content, "utf-8");
    }

    await git(worktree, "add", "-A");
    if (!(await git(worktree, "status", "--porcelain"))) {
      return { ...result, skippedReason: "nothing to document" };
    }

    const identity = await git(worktree, "config", "user.email").catch(() => "");
    const idArgs = identity ? [] : ["-c", "user.name=DocAgent", "-c", "user.email=docagent@localhost"];
    const message = opts.commitMessage ?? defaultCommitMessage(result);
    await git(worktree, ...idArgs, "commit", "--quiet", "--no-verify", "-m", message);
    if (opts.replaceBranch) await git(opts.repoPath, "branch", "--force", branch, await git(worktree, "rev-parse", "HEAD"));

    committed = true;
    result.branch = branch;
    result.commit = await git(worktree, "rev-parse", "HEAD");
    return result;
  } finally {
    await git(opts.repoPath, "worktree", "remove", "--force", worktree).catch(() => undefined);
    await fsp.rm(tmpRoot, { recursive: true, force: true });
    if (!committed && !opts.replaceBranch) await git(opts.repoPath, "branch", "-D", branch).catch(() => undefined);
  }
}

async function writeDirect(
  byFile: Map<string, { language: Language; nodes: KnowledgeNode[] }>,
  opts: InlineDocsOptions,
  result: InlineDocsResult,
): Promise<InlineDocsResult> {
  for (const [file, { language, nodes }] of byFile) {
    const full = path.join(opts.repoPath, file);
    const current = await fsp.readFile(full, "utf-8").catch(() => null);
    if (current === null) continue;
    const expected = opts.expected?.get(file);
    if (expected !== undefined && expected !== current) {
      result.filesSkippedChanged.push(file);
      continue;
    }
    const applied = applyDocsToSource(current, language, nodes);
    if (tally(result, file, current, applied)) await fsp.writeFile(full, applied.source, "utf-8");
  }
  for (const extra of opts.extraFiles ?? []) {
    const target = path.join(opts.repoPath, extra.path);
    if (!extra.overwrite && (await exists(target))) continue;
    await fsp.mkdir(path.dirname(target), { recursive: true });
    await fsp.writeFile(target, extra.content, "utf-8");
  }
  if (!result.filesModified.length && !result.filesSkippedChanged.length) result.skippedReason = "nothing to document";
  return result;
}

function groupNodesByFile(graph: KnowledgeGraph): Map<string, { language: Language; nodes: KnowledgeNode[] }> {
  const byFile = new Map<string, { language: Language; nodes: KnowledgeNode[] }>();
  for (const node of Object.values(graph.nodes)) {
    if (node.level === "module" || node.level === "solution") continue;
    if (node.doc.generatedBy !== "llm") continue;
    const file = node.level === "file" ? node.path : node.source?.path ?? node.path;
    const language = node.language ?? graph.nodes[`file:${file}`]?.language;
    if (!language || language === "unknown") continue;
    const entry = byFile.get(file) ?? { language, nodes: [] };
    entry.nodes.push(node);
    byFile.set(file, entry);
  }
  return byFile;
}

function tally(result: InlineDocsResult, file: string, original: string, applied: { source: string; documented: number; skipped: number }): boolean {
  result.symbolsSkippedExisting += applied.skipped;
  if (applied.documented === 0 || applied.source === original) return false;
  result.symbolsDocumented += applied.documented;
  result.filesModified.push(file);
  return true;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  // DOCAGENT_HOOK tells DocAgent's own git hooks not to start another run for the docs commit.
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args], { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, DOCAGENT_HOOK: "1" } });
  return stdout.trim();
}

async function uniqueBranchName(repo: string, base: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? base : `${base}-${n}`;
    const taken = await git(repo, "rev-parse", "--verify", "--quiet", `refs/heads/${candidate}`).then(() => true, () => false);
    if (!taken) return candidate;
  }
}

function defaultBranchName(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `docagent/docs-${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

function defaultCommitMessage(result: InlineDocsResult): string {
  return `docs: add DocAgent-generated documentation\n\n${result.symbolsDocumented} symbol(s) documented across ${result.filesModified.length} file(s).`;
}

async function exists(p: string): Promise<boolean> {
  return fsp.access(p).then(() => true, () => false);
}
