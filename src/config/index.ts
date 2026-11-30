import { cosmiconfig } from "cosmiconfig";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CliOptions, InlineDocsMode, OutputFormat, ResolvedConfig } from "../models/index.js";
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
  const fileConfig = await loadConfigFile(cliOptions.repoPath, cliOptions.configFile);
  const merged = mergeConfigs(cliOptions, fileConfig);
  validate(merged);
  return merged;
}

async function loadConfigFile(
  repoPath: string,
  explicitPath?: string,
): Promise<Partial<ResolvedConfig>> {
  if (explicitPath) {
    const explorer = cosmiconfig("docagent");
    const result = await explorer.load(explicitPath);
    return (result?.config as Partial<ResolvedConfig>) ?? {};
  }

  const explorer = cosmiconfig("docagent", {
    searchPlaces: [
      ".docagent.yml",
      ".docagent.yaml",
      "docagent.config.js",
    ],
  });

  const result = await explorer.search(repoPath);
  return (result?.config as Partial<ResolvedConfig>) ?? {};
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
