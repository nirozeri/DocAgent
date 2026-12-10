import { cosmiconfig } from "cosmiconfig";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import type { CliOptions, InlineDocsMode, LLMConfig, OutputFormat, ResolvedConfig } from "../models/index.js";
import { ALL_OUTPUT_FORMATS } from "../models/index.js";

const DEFAULTS: Omit<ResolvedConfig, "repoPath" | "outputDir"> = {
  // The README draft is opt-in (it's for people to finish, and costs one more AI request).
  formats: ALL_OUTPUT_FORMATS.filter((f) => f !== "readme"),
  exclude: [
    "node_modules", "dist", "build", "out", "target", ".git", "vendor", "__pycache__", ".venv", "venv",
    "coverage", ".next", "cdk.out", "docagent-output", ".docagent",
  ],
  include: [],
  ci: false,
  verbose: false,
  quiet: false,
  concurrency: 5,
  inlineDocs: "off",
  fresh: false,
};

/** Format aliases accepted on the CLI / in config: "ai" = the three AI formats, "all" = everything. */
export function expandFormats(input: string[]): OutputFormat[] {
  const out = new Set<OutputFormat>();
  for (const raw of input.flatMap((f) => f.split(","))) {
    const f = raw.trim().toLowerCase();
    if (!f) continue;
    if (f === "all") ALL_OUTPUT_FORMATS.forEach((x) => out.add(x));
    else if (f === "ai") (["knowledge", "llms-txt", "agents-md"] as const).forEach((x) => out.add(x));
    else if (f === "json") out.add("knowledge");
    else if (f === "md") out.add("markdown");
    else out.add(f as OutputFormat);
  }
  // llms.txt links into the Markdown tree
  if (out.has("llms-txt")) out.add("markdown");
  return [...out];
}

/** `true` (older settings) means a new branch; anything unknown means off. */
export function toInlineDocsMode(value: unknown): InlineDocsMode {
  if (value === true || value === "branch") return "branch";
  if (value === "direct") return "direct";
  return "off";
}

/** Default output folder: ~/DocAgent. Each project and run gets its own folder inside (see src/app/runs.ts). */
export function defaultOutputDir(): string {
  return path.join(os.homedir(), "DocAgent");
}

export async function loadConfig(cliOptions: CliOptions): Promise<ResolvedConfig> {
  const { config: fileConfig, notices } = await loadConfigFile(cliOptions.repoPath, cliOptions.configFile);
  const merged = mergeConfigs(cliOptions, fileConfig);
  if (notices.length) merged.notices = notices;
  validate(merged);
  return merged;
}

/** Repo config files, in the order they're looked for. Only data formats: a repository's own code never runs. */
export const REPO_CONFIG_FILES = [".docagent.yml", ".docagent.yaml", ".docagent.json"] as const;
/** Code-based config names. They are never loaded from a repository. */
const IGNORED_CODE_CONFIGS = ["docagent.config.js", "docagent.config.cjs", "docagent.config.mjs", "docagent.config.ts"];
const MAX_REPO_CONFIG_BYTES = 64 * 1024;

async function loadConfigFile(
  repoPath: string,
  explicitPath?: string,
): Promise<{ config: Partial<ResolvedConfig>; notices: string[] }> {
  // A file the caller names explicitly is the caller's own configuration and is trusted in full.
  if (explicitPath) {
    const explorer = cosmiconfig("docagent");
    const result = await explorer.load(explicitPath);
    return { config: (result?.config as Partial<ResolvedConfig>) ?? {}, notices: [] };
  }
  return loadRepoConfig(repoPath);
}

/**
 * The config file inside the repository being documented. The repository may be someone
 * else's (a cloned link), so it is untrusted input: it is parsed as data, never executed,
 * and only settings that describe *what* to document are kept. Which AI to use, its
 * address, credentials, where output goes and whether files are changed stay with the
 * caller (flags, --config, saved settings). See {@link repoSafeConfig}.
 */
export async function loadRepoConfig(repoPath: string): Promise<{ config: Partial<ResolvedConfig>; notices: string[] }> {
  const notices: string[] = [];
  for (const name of IGNORED_CODE_CONFIGS) {
    if (fs.existsSync(path.join(repoPath, name))) {
      notices.push(`${name} in the repository was not loaded: DocAgent never runs code from the project it documents. Use .docagent.yml, or pass your own file with --config.`);
    }
  }
  for (const name of REPO_CONFIG_FILES) {
    const file = path.join(repoPath, name);
    let stat: fs.Stats;
    try { stat = await fsp.lstat(file); } catch { continue; }
    if (!stat.isFile()) { notices.push(`${name} is not a regular file, so it was ignored.`); break; }
    if (stat.size > MAX_REPO_CONFIG_BYTES) { notices.push(`${name} is larger than 64 KB, so it was ignored.`); break; }
    const text = await fsp.readFile(file, "utf-8");
    const json = name.endsWith(".json");
    let raw: unknown;
    try {
      raw = json ? JSON.parse(text) : parseYaml(text, { maxAliasCount: 50 });
    } catch (e) {
      throw new Error(`${name} in the repository is not valid ${json ? "JSON" : "YAML"}: ${(e as Error).message.split("\n")[0]}`);
    }
    const { config, ignored } = repoSafeConfig(raw);
    if (ignored.length) {
      notices.push(`${name}: ignored ${ignored.join(", ")}. A repository's config can't choose the AI, its address or key, the output folder, or changes to files. Set those with command-line flags or --config.`);
    }
    return { config, notices };
  }
  return { config: {}, notices };
}

const REPO_LLM_KEYS = ["provider", "model", "maxTokens", "temperature", "totalBudget", "maxConsecutiveFailures"] as const;

/**
 * Keep only validated, data-only settings from a repository's config.
 * `llm` may tune the model of the AI the caller picked; its `provider` only says
 * which AI the tuning is meant for and never selects one (see pickLLM in app/session.ts).
 */
export function repoSafeConfig(raw: unknown): { config: Partial<ResolvedConfig>; ignored: string[] } {
  const config: Partial<ResolvedConfig> = {};
  const ignored: string[] = [];
  if (raw === null || raw === undefined) return { config, ignored };
  if (typeof raw !== "object" || Array.isArray(raw)) throw new Error("The repository's DocAgent config must be a set of key: value settings.");
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    switch (key) {
      case "formats": config.formats = stringList(value, key) as OutputFormat[]; break;
      case "exclude": config.exclude = stringList(value, key); break;
      case "include": config.include = stringList(value, key); break;
      case "concurrency":
        if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("concurrency must be a number");
        config.concurrency = value;
        break;
      case "verbose":
      case "quiet":
        if (typeof value !== "boolean") throw new Error(`${key} must be true or false`);
        config[key] = value;
        break;
      case "llm": {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("llm must be a set of settings");
        const llm: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          if ((REPO_LLM_KEYS as readonly string[]).includes(k)) llm[k] = v;
          else ignored.push(`llm.${k}`);
        }
        if (llm["provider"] !== undefined && typeof llm["provider"] !== "string") throw new Error("llm.provider must be text");
        const model = llm["model"];
        if (model !== undefined && (typeof model !== "string" || !/^[\w.:/@+-]{1,200}$/.test(model) || model.includes("://"))) {
          throw new Error("llm.model must be a model name (letters, digits and . : / @ + - _)");
        }
        if (Object.keys(llm).length) config.llm = { provider: "", model: "", ...llm } as LLMConfig;
        break;
      }
      default: ignored.push(key);
    }
  }
  return { config, ignored };
}

function stringList(value: unknown, key: string): string[] {
  const list = typeof value === "string" ? [value] : value;
  if (!Array.isArray(list) || list.length > 1000 || !list.every((v) => typeof v === "string" && v.length <= 500)) {
    throw new Error(`${key} must be a list of text values`);
  }
  return list as string[];
}

function mergeConfigs(
  cli: CliOptions,
  file: Partial<ResolvedConfig>,
): ResolvedConfig {
  const concurrency = Math.max(1, Math.min(20, cli.concurrency ?? file.concurrency ?? DEFAULTS.concurrency));
  return {
    repoPath: path.resolve(cli.repoPath),
    outputDir: path.resolve(cli.outputDir ?? file.outputDir ?? defaultOutputDir()),
    formats: expandFormats(cli.formats ?? file.formats ?? DEFAULTS.formats),
    exclude: cli.exclude ?? file.exclude ?? DEFAULTS.exclude,
    include: cli.include ?? file.include ?? DEFAULTS.include,
    ci: cli.ci ?? file.ci ?? DEFAULTS.ci,
    verbose: cli.verbose ?? file.verbose ?? DEFAULTS.verbose,
    quiet: cli.quiet ?? file.quiet ?? DEFAULTS.quiet,
    concurrency,
    inlineDocs: toInlineDocsMode(cli.inlineDocs ?? file.inlineDocs ?? DEFAULTS.inlineDocs),
    fresh: cli.fresh ?? DEFAULTS.fresh,
    llm: file.llm,
  };
}

function validate(config: ResolvedConfig): void {
  if (!fs.existsSync(config.repoPath)) {
    throw new Error(`Repository path does not exist: ${config.repoPath}`);
  }
  if (!fs.statSync(config.repoPath).isDirectory()) {
    throw new Error(`Repository path is not a directory: ${config.repoPath}`);
  }
  if (config.formats.length === 0) {
    throw new Error("At least one output format required");
  }
  for (const fmt of config.formats) {
    if (!ALL_OUTPUT_FORMATS.includes(fmt)) {
      throw new Error(`Invalid output format: ${fmt}. Valid: ${ALL_OUTPUT_FORMATS.join(", ")}, ai, all`);
    }
  }
  if (config.llm) {
    validateLLMConfig(config.llm);
  }
}

function validateLLMConfig(llm: import("../models/index.js").LLMConfig): void {
  if (llm.maxTokens !== undefined) {
    if (!Number.isInteger(llm.maxTokens) || llm.maxTokens < 1 || llm.maxTokens > 8192) {
      throw new Error("maxTokens must be an integer between 1 and 8192");
    }
  }
  if (llm.temperature !== undefined) {
    if (typeof llm.temperature !== "number" || llm.temperature < 0.0 || llm.temperature > 1.0) {
      throw new Error("temperature must be a number between 0.0 and 1.0");
    }
  }
  if (llm.maxConsecutiveFailures !== undefined) {
    if (!Number.isInteger(llm.maxConsecutiveFailures) || llm.maxConsecutiveFailures < 1) {
      throw new Error("maxConsecutiveFailures must be an integer of at least 1");
    }
  }
}
