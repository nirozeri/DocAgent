import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);

export interface ResolvedSource {
  /** Absolute local path to document. */
  repoPath: string;
  remoteUrl?: string;
  branch?: string;
  commit?: string;
  /** True when DocAgent cloned the repo into its own cache. */
  cloned: boolean;
}

/** Recognise git URLs: https://…, ssh://…, git@host:org/repo, …/repo.git */
export function isRemoteRepo(input: string): boolean {
  return /^(https?|ssh|git):\/\//.test(input) || /^[\w.-]+@[\w.-]+:/.test(input) || (/\.git$/.test(input) && !fs.existsSync(input));
}

/** Where cloned repos are cached so re-runs only fetch changes (and reuse docs). */
export function cacheDir(): string {
  return process.env["DOCAGENT_HOME"] ?? path.join(os.homedir(), ".docagent");
}

/**
 * Turn a user-supplied location (local path or git URL) into a local folder.
 * Remote repos are shallow-cloned into ~/.docagent/repos/<name>-<hash>; an
 * existing clone is updated in place.
 */
export async function resolveSource(input: string, opts: { branch?: string; onStatus?: (msg: string) => void } = {}): Promise<ResolvedSource> {
  if (!isRemoteRepo(input)) {
    const repoPath = path.resolve(input);
    if (!fs.existsSync(repoPath) || !fs.statSync(repoPath).isDirectory()) {
      throw new Error(`Folder not found: ${repoPath}`);
    }
    return { repoPath, cloned: false, ...(await gitMeta(repoPath)) };
  }

  // The link and branch are passed to git as arguments: never let one be read as an option.
  if (input.startsWith("-") || /[\0\r\n]/.test(input)) throw new Error(`That doesn't look like a repository link: ${input}`);
  if (opts.branch !== undefined && !isSafeRef(opts.branch)) throw new Error(`That isn't a valid branch name: ${opts.branch}`);
  await ensureGit();
  const name = input.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).pop() ?? "repo";
  const slug = `${name}-${createHash("sha256").update(input + (opts.branch ?? "")).digest("hex").slice(0, 8)}`;
  const target = path.join(cacheDir(), "repos", slug);

  if (fs.existsSync(path.join(target, ".git"))) {
    opts.onStatus?.(`Updating cached copy of ${input}…`);
    const ref = opts.branch ?? "HEAD";
    await git(target, ["fetch", "--depth", "1", "--no-recurse-submodules", "--", "origin", ref]);
    await git(target, ["reset", "--hard", "FETCH_HEAD"]);
  } else {
    opts.onStatus?.(`Downloading ${input}…`);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // No submodules, no "ext::" transports, no password prompts that would hang a run.
    const args = ["-c", "protocol.ext.allow=never", "clone", "--depth", "1", "--no-recurse-submodules", ...(opts.branch ? ["--branch", opts.branch] : []), "--", input, target];
    try {
      await exec("git", args, { maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
    } catch (error) {
      fs.rmSync(target, { recursive: true, force: true });
      throw new Error(friendlyCloneError(input, error));
    }
  }

  return { repoPath: target, cloned: true, ...(await gitMeta(target)), remoteUrl: input };
}

async function gitMeta(dir: string): Promise<Pick<ResolvedSource, "remoteUrl" | "branch" | "commit">> {
  try {
    const [commit, branch, remote] = await Promise.all([
      git(dir, ["rev-parse", "HEAD"]),
      git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
      git(dir, ["config", "--get", "remote.origin.url"]).catch(() => ""),
    ]);
    return { commit: commit || undefined, branch: branch || undefined, remoteUrl: remote || undefined };
  } catch {
    return {};
  }
}

/** A branch or tag name git would accept, and that can't be mistaken for an option. */
export function isSafeRef(ref: string): boolean {
  return /^[\w][\w./-]{0,199}$/.test(ref) && !ref.includes("..") && !ref.endsWith(".lock") && !ref.endsWith("/") && !ref.endsWith(".");
}

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec("git", ["-C", dir, ...args], { maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

async function ensureGit(): Promise<void> {
  try {
    await exec("git", ["--version"]);
  } catch {
    throw new Error("Git is required to download remote repositories. Install it from https://git-scm.com and try again.");
  }
}

function friendlyCloneError(url: string, error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (/Authentication failed|could not read Username|Permission denied|403/i.test(msg)) {
    return `Couldn't access ${url}: authentication failed. Make sure you can run "git clone ${url}" yourself (log in or set up SSH keys), then try again.`;
  }
  if (/not found|does not exist|404/i.test(msg)) {
    return `Repository not found: ${url}. Check the URL (and branch name, if you gave one).`;
  }
  if (/Could not resolve host|unable to access/i.test(msg)) {
    return `Couldn't reach ${url}. Check your internet connection or VPN.`;
  }
  return `Failed to download ${url}: ${msg.split("\n").slice(-3).join(" ")}`;
}
