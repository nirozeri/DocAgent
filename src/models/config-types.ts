/**
 * Where generated doc comments go: "off" → only separate doc files are written;
 * "branch" → comments are committed on a new git branch; "direct" → comments are written into the working files.
 */
export type InlineDocsMode = "off" | "branch" | "direct";

// ─── Configuration Types ─────────────────────────────────────────────────────

/**
 * knowledge  → knowledge.json (full multi-level graph, machine-readable)
 * llms-txt   → llms.txt + llms-full.txt (llmstxt.org)
 * agents-md  → AGENTS.md (agents.md convention for coding agents)
 * markdown   → hierarchical Markdown tree + mkdocs.yml
 * html       → static HTML site
 */
/** "readme" → README.draft.md, a README draft for a person to edit (never the project's own README). */
export type OutputFormat = "knowledge" | "llms-txt" | "agents-md" | "markdown" | "html" | "readme";

export const ALL_OUTPUT_FORMATS: OutputFormat[] = ["knowledge", "llms-txt", "agents-md", "markdown", "html", "readme"];

export interface CliOptions {
  repoPath: string;
  /** Original user input (local path or git URL) — informational. */
  source?: string;
  branch?: string;
  outputDir?: string;
  configFile?: string;
  formats?: OutputFormat[];
  exclude?: string[];
  include?: string[];
  ci?: boolean;
  verbose?: boolean;
  quiet?: boolean;
  concurrency?: number;
  /** Doc comments in the source: `true` means "branch" (kept for older settings and .docagent.yml files). */
  inlineDocs?: boolean | InlineDocsMode;
  /** Ignore docs from the previous run and regenerate everything. */
  fresh?: boolean;
}

export interface LLMConfig {
  /** "ollama" | "bedrock" | "openai" | "anthropic" | "codex" */
  provider: string;
  model: string;
  /** Prefer apiKeyEnv; a literal key is never written to disk by docagent. */
  apiKey?: string;
  /** Name of the environment variable holding the API key (e.g. "OPENAI_API_KEY"). */
  apiKeyEnv?: string;
  /** openai: OpenAI-compatible base URL (default https://api.openai.com/v1). anthropic: API base URL. */
  baseUrl?: string;
  region?: string;
  host?: string;
  maxTokens?: number;
  temperature?: number;
  totalBudget?: number;
  maxConsecutiveFailures?: number;
}

export interface ResolvedConfig {
  repoPath: string;
  outputDir: string;
  /** Earlier run whose docs are reused for unchanged code (default: outputDir). */
  previousDir?: string;
  formats: OutputFormat[];
  exclude: string[];
  include: string[];
  ci: boolean;
  verbose: boolean;
  quiet: boolean;
  concurrency: number;
  inlineDocs: InlineDocsMode;
  /** For "branch": always use this branch, moving it to the new docs commit (automatic runs). Default: a new dated branch. */
  inlineBranch?: string;
  fresh: boolean;
  llm?: LLMConfig;
  /** Settings that were found but not used (e.g. untrusted keys in the repo's .docagent.yml). */
  notices?: string[];
  /** Git metadata of the documented repo (filled by the source resolver). */
  repoMeta?: { remoteUrl?: string; branch?: string; commit?: string; cloned?: boolean };
}
