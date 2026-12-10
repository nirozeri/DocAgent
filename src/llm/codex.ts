import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LLMConfig } from "../models/index.js";

/**
 * Codex (OpenAI's coding agent CLI) as the AI: each request runs
 * `codex exec` once, so DocAgent uses whatever Codex is set up with — a
 * ChatGPT sign-in, an OpenAI key, or a provider such as Amazon Bedrock in
 * ~/.codex/config.toml. Codex runs read-only in an empty folder and is told
 * to answer directly, so it never looks at or changes your files.
 */

/** "default" = the model set up in Codex itself; anything else is passed as `-m`. */
export const CODEX_DEFAULT_MODEL = "default";

/** Codex has its own instructions on top of each prompt, so every answer takes a while. */
export const CODEX_SECONDS_PER_ANSWER = 18;

const TIMEOUT_MS = 5 * 60_000;

/** Model names Codex accepts; also keeps a model from being read as a command-line flag. */
const MODEL_ID = /^[A-Za-z0-9][\w.:/@-]{0,127}$/;

/** Where `codex` is installed, or null. Looks on PATH and in the usual install folders. */
export function findCodex(opts: { home?: string; pathDirs?: string[] } = {}): string | null {
  const home = opts.home ?? os.homedir();
  const dirs = opts.pathDirs ?? [
    ...(process.env["PATH"] ?? "").split(path.delimiter),
    path.join(home, ".toolbox", "bin"), path.join(home, ".local", "bin"), path.join(home, ".npm-global", "bin"),
    "/opt/homebrew/bin", "/usr/local/bin",
  ];
  const names = process.platform === "win32" ? ["codex.cmd", "codex.exe", "codex"] : ["codex"];
  for (const dir of dirs) {
    for (const name of names) {
      const file = dir && path.join(dir, name);
      if (file && fs.existsSync(file)) return file;
    }
  }
  return null;
}

/** The model and provider set in ~/.codex/config.toml (top level only), for labels. */
export function codexSetup(home = os.homedir()): { model?: string; provider?: string } {
  let text = "";
  try { text = fs.readFileSync(path.join(process.env["CODEX_HOME"] ?? path.join(home, ".codex"), "config.toml"), "utf-8"); } catch { return {}; }
  const top = text.split(/^\s*\[/m)[0] ?? "";
  const value = (key: string) => new RegExp(`^\\s*${key}\\s*=\\s*"([^"]+)"`, "m").exec(top)?.[1];
  return { model: value("model"), provider: value("model_provider") };
}

export interface CodexResult {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

/** The arguments for one `codex exec`; the prompt goes in on stdin. */
export function codexArgs(model: string): string[] {
  const args = ["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--json", "--color", "never"];
  if (model && model !== CODEX_DEFAULT_MODEL) {
    if (!MODEL_ID.test(model)) throw new Error(`"${model}" isn't a valid Codex model name.`);
    args.push("-m", model);
  }
  args.push("-");
  return args;
}

/** Codex's JSONL events → the final answer and token use. Throws when the turn failed. */
export function parseCodexEvents(stdout: string): CodexResult {
  let text = "";
  let inputTokens = 0;
  let outputTokens = 0;
  let failure = "";
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let event: { type?: string; item?: { type?: string; text?: string }; usage?: { input_tokens?: number; output_tokens?: number }; error?: { message?: string }; message?: string };
    try { event = JSON.parse(line); } catch { continue; }
    if (event.type === "item.completed" && event.item?.type === "agent_message") text = event.item.text ?? text;
    else if (event.type === "turn.completed") {
      inputTokens += event.usage?.input_tokens ?? 0;
      outputTokens += event.usage?.output_tokens ?? 0;
    } else if (event.type === "turn.failed" || event.type === "error") failure = event.error?.message ?? event.message ?? "Codex couldn't answer.";
  }
  if (failure && !text) throw new Error(failure);
  return { text, inputTokens, outputTokens };
}

/** Wraps DocAgent's prompt so Codex answers in its reply instead of working on files. */
export function codexPrompt(prompt: string, system?: string): string {
  return [
    "Answer the request below directly in your reply. Do not run commands, read or write files, or use tools — everything you need is in the request.",
    system ? `\n<instructions>\n${system}\n</instructions>` : "",
    `\n<request>\n${prompt}\n</request>`,
  ].join("\n");
}

let workDir: string | null = null;
/** An empty folder for Codex to run in, so its read-only sandbox has nothing to read. */
function emptyWorkDir(): string {
  if (!workDir || !fs.existsSync(workDir)) workDir = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-codex-"));
  return workDir;
}

export async function runCodex(binary: string, config: Pick<LLMConfig, "model">, prompt: string, system?: string): Promise<CodexResult> {
  const args = codexArgs(config.model || CODEX_DEFAULT_MODEL);
  const { stdout, stderr, code } = await new Promise<{ stdout: string; stderr: string; code: number | null }>((resolve, reject) => {
    const child = spawn(binary, args, { cwd: emptyWorkDir(), stdio: ["pipe", "pipe", "pipe"], env: process.env, shell: process.platform === "win32" && /\.cmd$/i.test(binary) });
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGTERM"); reject(new Error("Codex took more than 5 minutes to answer.")); }, TIMEOUT_MS);
    child.stdout.on("data", (d: Buffer) => { out += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { err += d.toString(); });
    child.on("error", (e) => { clearTimeout(timer); reject(e); });
    child.on("close", (c) => { clearTimeout(timer); resolve({ stdout: out, stderr: err, code: c }); });
    child.stdin.on("error", () => undefined);
    child.stdin.end(codexPrompt(prompt, system));
  });
  try {
    const result = parseCodexEvents(stdout);
    if (code !== 0 && !result.text) throw new Error(lastLines(stderr) || `Codex stopped with exit code ${code}.`);
    return result;
  } catch (error) {
    throw new Error(error instanceof Error && error.message ? error.message : lastLines(stderr) || "Codex couldn't answer.");
  }
}

/** Plain-language versions of the errors people actually hit. */
export function mapCodexError(error: unknown): string {
  const msg = error instanceof Error ? error.message : String(error);
  if (/ENOENT/.test(msg)) return "Codex isn't installed on this computer. Install it (npm install -g @openai/codex), sign in with `codex login`, then try again.";
  if (/not logged in|login|sign in|401|unauthori[sz]ed|authentication/i.test(msg)) return "Codex isn't signed in. Run `codex login` in a terminal, then try again.";
  if (/credential|ExpiredToken|security token/i.test(msg)) return `Codex couldn't get its credentials. Make sure \`codex\` works in a terminal, then try again.\n${msg}`;
  if (/model/i.test(msg) && /not found|does not exist|unsupported|invalid/i.test(msg)) return `Codex can't use that model. Pick "Codex's own model" or check the name.\n${msg}`;
  return `Codex couldn't answer: ${msg}`;
}

function lastLines(text: string, n = 4): string {
  return text.trim().split("\n").filter((l) => l.trim()).slice(-n).join("\n");
}
