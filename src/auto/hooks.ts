import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Git hooks that start an automatic run after commits (post-commit), pulls
 * (post-merge) and rebases/amends (post-rewrite). DocAgent only adds a clearly
 * marked block, so existing hooks (Husky, pre-commit, your own scripts) keep
 * working, and `docagent auto off` removes exactly what it added.
 *
 * The block starts DocAgent in the background and returns at once, so a commit
 * is never slowed down or blocked.
 */

export const HOOK_NAMES = ["post-commit", "post-merge", "post-rewrite"] as const;
const BEGIN = "# >>> docagent >>>";
const END = "# <<< docagent <<<";

/**
 * Where DocAgent's hooks go. A core.hooksPath set by the repo itself (e.g. Husky's
 * .husky) is used. One set globally or system-wide belongs to another tool (a
 * security scanner, your own global hooks) and is never touched — the hooks then
 * go in the repo's own .git/hooks, which such tools usually run as well.
 */
export async function hooksLocation(repoPath: string): Promise<{ dir: string; note?: string }> {
  const common = (await execFileAsync("git", ["-C", repoPath, "rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim();
  const local = path.join(common, "hooks");
  const scoped = await execFileAsync("git", ["-C", repoPath, "config", "--show-scope", "--get", "core.hooksPath"]).then((r) => r.stdout.trim(), () => "");
  if (!scoped) return { dir: local };
  const [scope, value = ""] = scoped.split("\t");
  if (scope === "local" || scope === "worktree") {
    const top = (await execFileAsync("git", ["-C", repoPath, "rev-parse", "--show-toplevel"])).stdout.trim();
    return { dir: path.resolve(top, value) };
  }
  return {
    dir: local,
    note: `Git is set up (${scope} core.hooksPath = ${value}) to run hooks from another tool, which DocAgent leaves alone. Its hooks are in .git/hooks and run only if that tool passes hooks on to the repo — check with \`docagent status\` after your next commit.`,
  };
}

export async function hooksDir(repoPath: string): Promise<string> {
  return (await hooksLocation(repoPath)).dir;
}

/** The command that runs this same DocAgent (built CLI, or the dev setup via tsx). */
export function selfCommand(): string[] {
  return [stableNodePath(), ...process.execArgv, path.resolve(process.argv[1] ?? "docagent")];
}

/**
 * Node's path as found on PATH when it's the same program (e.g. /opt/homebrew/bin/node
 * rather than .../Cellar/node/25.2.1/bin/node), so hooks keep working after Node is upgraded.
 */
function stableNodePath(): string {
  const real = safeRealpath(process.execPath);
  for (const dir of (process.env["PATH"] ?? "").split(path.delimiter)) {
    const candidate = path.join(dir, path.basename(process.execPath));
    if (dir && safeRealpath(candidate) === real) return candidate;
  }
  return process.execPath;
}

function safeRealpath(p: string): string | null {
  try { return fs.realpathSync(p); } catch { return null; }
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function hookBlock(repoPath: string, command = selfCommand()): string {
  const cmd = [...command, "auto", "run", "--trigger", "commit", "--path", path.resolve(repoPath)].map(shellQuote).join(" ");
  return [
    `${BEGIN} added by \`docagent auto on\` — remove with \`docagent auto off\``,
    `if [ -z "$DOCAGENT_HOOK" ]; then`,
    `  DOCAGENT_HOOK=1 nohup ${cmd} >/dev/null 2>&1 &`,
    `fi`,
    END,
  ].join("\n");
}

export async function installHooks(repoPath: string, command?: string[]): Promise<string[]> {
  const dir = await hooksDir(repoPath);
  await fsp.mkdir(dir, { recursive: true });
  const block = hookBlock(repoPath, command);
  const written: string[] = [];
  for (const name of HOOK_NAMES) {
    const file = path.join(dir, name);
    const existing = await fsp.readFile(file, "utf-8").catch(() => null);
    const base = existing === null ? "#!/bin/sh\n" : stripBlock(existing);
    await fsp.writeFile(file, `${base.replace(/\n*$/, "\n")}\n${block}\n`, "utf-8");
    await fsp.chmod(file, 0o755);
    written.push(file);
  }
  return written;
}

export async function removeHooks(repoPath: string): Promise<string[]> {
  const dir = await hooksDir(repoPath);
  const changed: string[] = [];
  for (const name of HOOK_NAMES) {
    const file = path.join(dir, name);
    const existing = await fsp.readFile(file, "utf-8").catch(() => null);
    if (existing === null || !existing.includes(BEGIN)) continue;
    const rest = stripBlock(existing);
    // Nothing left but the shebang DocAgent wrote → remove the file.
    if (!rest.replace(/^#!.*\n?/, "").trim()) await fsp.rm(file, { force: true });
    else await fsp.writeFile(file, rest.replace(/\n*$/, "\n"), "utf-8");
    changed.push(file);
  }
  return changed;
}

export async function hooksInstalled(repoPath: string): Promise<boolean> {
  try {
    const text = await fsp.readFile(path.join(await hooksDir(repoPath), "post-commit"), "utf-8");
    return text.includes(BEGIN);
  } catch {
    return false;
  }
}

function stripBlock(text: string): string {
  const start = text.indexOf(BEGIN);
  if (start < 0) return text;
  const end = text.indexOf(END, start);
  const after = end < 0 ? "" : text.slice(end + END.length).replace(/^\n/, "");
  return (text.slice(0, start).replace(/\n+$/, "\n") + after).replace(/\n{3,}/g, "\n\n");
}
