import type { LLMConfig, TokenUsage } from "../models/index.js";
import { withRetry, DEFAULT_RETRY_CONFIG } from "./retry.js";
import type { RetryContext } from "./retry.js";
import { CODEX_DEFAULT_MODEL, findCodex, mapCodexError, runCodex } from "./codex.js";
import { cleanModelId, knownService, normalizeBaseUrl, serviceKeyFromEnv } from "./services.js";

export interface InferOptions {
  maxTokens?: number;
  system?: string;
}

export type LLMEventListener = (type: "llm:retry" | "llm:failure", data: Record<string, unknown>) => void;

export interface LLMProvider {
  infer(prompt: string, options?: InferOptions): Promise<string>;
  /** Receives retry/failure notices; without one they are logged to stderr. */
  onEvent?: LLMEventListener;
  getTokenUsage(): TokenUsage;
  /** Preflight: verify connectivity/credentials/model. Throws Error with a friendly, actionable, non-technical message. */
  check(): Promise<void>;
  readonly name: string;
  readonly model: string;
}

export type ProviderName = "ollama" | "bedrock" | "openai" | "anthropic" | "codex";

export const PROVIDER_DEFAULTS: Record<ProviderName, { model: string; label: string; local: boolean }> = {
  ollama: { model: "qwen2.5-coder:7b", label: "Ollama — runs on your computer, free & private", local: true },
  bedrock: { model: "global.anthropic.claude-sonnet-5-5", label: "AWS Bedrock — uses your AWS account", local: false },
  openai: { model: "gpt-4o-mini", label: "OpenAI or any OpenAI-compatible server (LM Studio, vLLM, LiteLLM)", local: false },
  anthropic: { model: "claude-sonnet-5-5", label: "Anthropic Claude — needs an Anthropic API key", local: false },
  codex: { model: CODEX_DEFAULT_MODEL, label: "Codex — uses the Codex app installed on this computer and its sign-in", local: false },
};

export const DEFAULT_MAX_TOKENS = 1024;
export const DEFAULT_TEMPERATURE = 0.3;
const OPENAI_DEFAULT_BASE_URL = "https://api.openai.com/v1";

export class CircuitBreakerError extends Error {
  consecutiveFailures: number;
  lastError: string;

  constructor(failures: number, lastError: string) {
    super(`Circuit breaker triggered after ${failures} consecutive failures. Last error: ${lastError}`);
    this.name = "CircuitBreakerError";
    this.consecutiveFailures = failures;
    this.lastError = lastError;
  }
}

/**
 * Token use and the optional `totalBudget`. Calls run concurrently, so each one
 * reserves its worst case (estimated prompt + maxTokens) *before* it is sent, and
 * a call that wouldn't fit in what's left is skipped. Spend stays within the
 * budget up to the error of the prompt estimate (about 4 characters per token).
 */
export class TokenTracker {
  private inputTokens = 0;
  private outputTokens = 0;
  private callCount = 0;
  private reserved = 0;
  private budget: number | null;

  constructor(budget?: number) {
    this.budget = budget && budget > 0 ? budget : null;
  }

  isBudgetExceeded(): boolean {
    if (this.budget === null) return false;
    return this.inputTokens + this.outputTokens >= this.budget;
  }

  /** Reserve room for one call; returns a release function, or null if it doesn't fit. */
  reserve(tokens: number): (() => void) | null {
    if (this.budget === null) return () => {};
    const want = Math.max(1, Math.ceil(tokens));
    if (this.inputTokens + this.outputTokens + this.reserved + want > this.budget) return null;
    this.reserved += want;
    let released = false;
    return () => { if (!released) { released = true; this.reserved -= want; } };
  }

  record(inputTokens: number, outputTokens: number): void {
    this.inputTokens += inputTokens;
    this.outputTokens += outputTokens;
    this.callCount++;
  }

  getUsage(): TokenUsage {
    const total = this.inputTokens + this.outputTokens;
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: total,
      callCount: this.callCount,
      budgetTotal: this.budget,
      budgetRemaining: this.budget !== null ? Math.max(0, this.budget - total) : null,
    };
  }
}

export interface ProviderResponse {
  text: string;
  inputTokens: number;
  outputTokens: number;
}

export interface ProviderRequest {
  prompt: string;
  system?: string;
  maxTokens: number;
  temperature: number;
}

/**
 * Shared behaviour for all providers: token budget, retry with backoff,
 * circuit breaker and structured failure logging. Subclasses implement request().
 */
export abstract class BaseProvider implements LLMProvider {
  abstract readonly name: string;
  readonly model: string;
  protected maxTokens: number;
  protected temperature: number;
  private tracker: TokenTracker;
  private consecutiveFailures = 0;
  private maxConsecutiveFailures: number;
  onEvent?: LLMEventListener;

  constructor(config: LLMConfig, defaultModel: string) {
    this.model = config.model || defaultModel;
    this.maxTokens = config.maxTokens ?? DEFAULT_MAX_TOKENS;
    this.temperature = config.temperature ?? DEFAULT_TEMPERATURE;
    this.tracker = new TokenTracker(config.totalBudget);
    this.maxConsecutiveFailures = config.maxConsecutiveFailures ?? 5;
  }

  protected abstract request(req: ProviderRequest): Promise<ProviderResponse>;

  abstract check(): Promise<void>;

  /** Hook run before each inference (e.g. lazy health checks). Errors propagate to the caller. */
  protected async beforeInfer(): Promise<void> {}

  /** Whether infer should be skipped silently (e.g. missing credentials). */
  protected canInfer(): boolean {
    return true;
  }

  async infer(prompt: string, options?: InferOptions): Promise<string> {
    if (!this.canInfer() || this.tracker.isBudgetExceeded()) return "";
    await this.beforeInfer();

    const req: ProviderRequest = {
      prompt,
      system: options?.system,
      maxTokens: options?.maxTokens ?? this.maxTokens,
      temperature: this.temperature,
    };
    // Worst case for this call: the prompt (estimated) plus a full answer.
    const release = this.tracker.reserve((prompt.length + (req.system?.length ?? 0)) / 4 + req.maxTokens);
    if (!release) return "";

    try {
      const result = await withRetry(
        () => this.request(req),
        DEFAULT_RETRY_CONFIG,
        (ctx: RetryContext) => {
          this.notify("llm:retry", {
            attempt: ctx.attempt,
            maxAttempts: DEFAULT_RETRY_CONFIG.maxRetries,
            waitMs: Math.round(ctx.delayMs),
            error: ctx.error.message,
          });
        },
      );

      this.tracker.record(result.inputTokens, result.outputTokens);
      this.consecutiveFailures = 0;
      return result.text.trim();
    } catch (error) {
      this.consecutiveFailures++;
      const errorMessage = error instanceof Error ? error.message : String(error);
      this.notify("llm:failure", {
        error: errorMessage,
        consecutiveFailures: this.consecutiveFailures,
        maxConsecutiveFailures: this.maxConsecutiveFailures,
      });

      if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
        throw new CircuitBreakerError(this.consecutiveFailures, errorMessage);
      }

      return ""; // Skip this call
    } finally {
      release();
    }
  }

  getTokenUsage(): TokenUsage {
    return this.tracker.getUsage();
  }

  private notify(type: "llm:retry" | "llm:failure", data: Record<string, unknown>): void {
    const full = { provider: this.name, model: this.model, ...data };
    if (this.onEvent) this.onEvent(type, full);
    else console.error(JSON.stringify({ event: type, ...full, timestamp: new Date().toISOString() }));
  }
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * The key to send: one given for this run, then the env var named in `apiKeyEnv`.
 * The provider's standard env var (e.g. OPENAI_API_KEY) is only used for the provider's
 * own service — never sent to another server address unless `apiKeyEnv` asks for it.
 */
function resolveApiKey(config: LLMConfig, standardEnv: string, officialHost: string): string {
  if (config.apiKey) return config.apiKey;
  if (config.apiKeyEnv && process.env[config.apiKeyEnv]) return process.env[config.apiKeyEnv]!;
  return isHost(config.baseUrl, officialHost) ? process.env[standardEnv] ?? "" : "";
}

/** True when `baseUrl` is unset (the provider's default) or points at `host`. */
function isHost(baseUrl: string | undefined, host: string): boolean {
  if (!baseUrl) return true;
  try {
    return new URL(baseUrl).hostname === host;
  } catch {
    return false;
  }
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ─── Claude request compatibility ───────────────────────────────────────────

interface ClaudeMessage {
  content?: Array<{ type?: string; text?: string }>;
  stop_reason?: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

/**
 * Claude models differ in what a request may contain: newer ones reject
 * `temperature`, some think before answering unless told not to, and they
 * disagree on how to say "don't think". Start with the ideal request and drop
 * whatever a model refuses, remembering it for the rest of the run.
 */
export class ClaudeCompat {
  private temperature = true;
  private thinkingOff = true;

  async run(req: ProviderRequest, send: (body: Record<string, unknown>) => Promise<ClaudeMessage>): Promise<ProviderResponse> {
    let maxTokens = req.maxTokens;
    // Tokens of an answer that was all thinking still count towards the run's use.
    let spentIn = 0;
    let spentOut = 0;
    for (let attempt = 0; ; attempt++) {
      // Requests run in parallel: judge a refusal by what *this* request sent.
      const sentTemperature = this.temperature;
      const sentThinkingOff = this.thinkingOff;
      const body = {
        max_tokens: maxTokens,
        ...(sentTemperature ? { temperature: req.temperature } : {}),
        ...(sentThinkingOff ? { thinking: { type: "disabled" } } : {}),
        ...(req.system ? { system: req.system } : {}),
        messages: [{ role: "user", content: req.prompt }],
      };
      let data: ClaudeMessage;
      try {
        data = await send(body);
      } catch (error) {
        const msg = errorText(error);
        if (attempt < 3 && sentTemperature && /temperature/i.test(msg)) { this.temperature = false; continue; }
        if (attempt < 3 && sentThinkingOff && /thinking/i.test(msg)) { this.thinkingOff = false; continue; }
        throw error;
      }
      const text = (data.content ?? []).filter((c) => !c.type || c.type === "text").map((c) => c.text ?? "").join("");
      // The model spent the whole budget thinking: give it room once to actually answer.
      spentIn += data.usage?.input_tokens ?? 0;
      spentOut += data.usage?.output_tokens ?? 0;
      if (!text.trim() && data.stop_reason === "max_tokens" && maxTokens === req.maxTokens) { maxTokens = req.maxTokens * 4; continue; }
      return { text, inputTokens: spentIn, outputTokens: spentOut };
    }
  }
}

function isConnectionError(msg: string): boolean {
  return /ECONNREFUSED|ENOTFOUND|fetch failed|EAI_AGAIN|ETIMEDOUT/i.test(msg);
}

async function httpError(label: string, response: Response): Promise<Error> {
  const body = await response.text?.().catch(() => "") ?? "";
  return new Error(`${label} API error: ${response.status} ${response.statusText}${body ? ` - ${body.slice(0, 200)}` : ""}`);
}

// ─── Bedrock ────────────────────────────────────────────────────────────────

export class BedrockProvider extends BaseProvider {
  readonly name = "bedrock";
  private region: string;
  private client: unknown | null = null;
  private compat = new ClaudeCompat();

  constructor(config: LLMConfig) {
    super(config, PROVIDER_DEFAULTS.bedrock.model);
    this.region = config.region || process.env["AWS_REGION"] || "us-east-1";
  }

  protected async request(req: ProviderRequest): Promise<ProviderResponse> {
    const { BedrockRuntimeClient, InvokeModelCommand } = await import("@aws-sdk/client-bedrock-runtime");
    if (!this.client) {
      this.client = new BedrockRuntimeClient({ region: this.region });
    }

    const client = this.client as InstanceType<typeof BedrockRuntimeClient>;
    return this.compat.run(req, async (body) => {
      const response = await client.send(new InvokeModelCommand({
        modelId: this.model,
        contentType: "application/json",
        body: JSON.stringify({ anthropic_version: "bedrock-2023-05-31", ...body }),
      }));
      return JSON.parse(new TextDecoder().decode(response.body)) as ClaudeMessage;
    });
  }

  async check(): Promise<void> {
    try {
      await this.request({ prompt: "ping", maxTokens: 5, temperature: 0 });
    } catch (error) {
      throw new Error(mapBedrockError(error, this.model, this.region));
    }
  }
}

export function mapBedrockError(error: unknown, model: string, region: string): string {
  const msg = errorText(error);
  const name = error instanceof Error ? error.name : "";
  if (/CredentialsProviderError|Could not load credentials|ExpiredToken|security token.*(expired|invalid)|UnrecognizedClient/i.test(`${name} ${msg}`)) {
    return "AWS credentials are missing or expired. Sign in again (for example `aws sso login` or refresh your credentials) and retry.";
  }
  if (/\bLegacy\b|end of life/i.test(msg)) {
    return `Model "${model}" has been retired. Pick a newer model.`;
  }
  if (/AccessDenied|not authorized|don't have access/i.test(`${name} ${msg}`)) {
    return `Your AWS account doesn't have access to model "${model}" in ${region}. Enable it in the Bedrock console under "Model access", or pick another model.`;
  }
  if (/ResourceNotFound|model identifier is invalid|ValidationException.*model/i.test(`${name} ${msg}`)) {
    return `Model "${model}" was not found in ${region}. Check the model ID or try another region.`;
  }
  if (isConnectionError(msg) || /UnknownEndpoint|getaddrinfo/i.test(msg)) {
    return `Cannot reach AWS Bedrock in region "${region}". Check your internet connection and that the region is correct.`;
  }
  return `AWS Bedrock check failed: ${msg}`;
}

// ─── OpenAI-compatible ──────────────────────────────────────────────────────

/**
 * The working base address for an OpenAI-compatible server: the address as
 * given (tidied), or with /v1 added when that's where the server answers.
 * Known services already have the right address.
 */
export async function resolveOpenAiBase(input: string, apiKey?: string): Promise<string> {
  const base = normalizeBaseUrl(input);
  if (knownService(base) || /\/v\d+[a-z0-9]*$/i.test(base)) return base;
  const status = async (url: string) => {
    try {
      const res = await fetch(`${url}/models`, { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, signal: AbortSignal.timeout(4000) });
      return res.status;
    } catch { return 0; }
  };
  if ((await status(base)) !== 404) return base;
  const v1 = await status(`${base}/v1`);
  return v1 && v1 !== 404 ? `${base}/v1` : base;
}

export class OpenAIProvider extends BaseProvider {
  readonly name = "openai";
  private apiKey: string;
  private baseUrl: string;
  private keyEnv?: string;
  private resolved = false;

  constructor(config: LLMConfig) {
    super(config, PROVIDER_DEFAULTS.openai.model);
    this.baseUrl = normalizeBaseUrl(config.baseUrl || OPENAI_DEFAULT_BASE_URL);
    this.apiKey = resolveApiKey({ ...config, baseUrl: this.baseUrl }, "OPENAI_API_KEY", "api.openai.com");
    if (!this.apiKey && config.baseUrl) {
      // A known service's usual key variable, e.g. GEMINI_API_KEY — only ever sent to that service.
      const found = serviceKeyFromEnv(this.baseUrl);
      if (found) { this.apiKey = found.key; this.keyEnv = found.env; }
    }
  }

  /** "Google Gemini", "OpenAI", or the server's host name — for messages. */
  private get label(): string {
    const service = knownService(this.baseUrl);
    if (service) return service.name;
    try { return new URL(this.baseUrl).host; } catch { return this.baseUrl; }
  }

  private async resolveBase(): Promise<void> {
    if (this.resolved) return;
    this.resolved = true;
    this.baseUrl = await resolveOpenAiBase(this.baseUrl, this.apiKey);
  }

  protected async beforeInfer(): Promise<void> {
    await this.resolveBase();
  }

  private get isOfficial(): boolean {
    return isHost(this.baseUrl, "api.openai.com");
  }

  protected canInfer(): boolean {
    // Self-hosted OpenAI-compatible servers often need no key.
    return Boolean(this.apiKey) || !this.isOfficial;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.apiKey) h["Authorization"] = `Bearer ${this.apiKey}`;
    return h;
  }

  protected async request(req: ProviderRequest): Promise<ProviderResponse> {
    const messages = [
      ...(req.system ? [{ role: "system", content: req.system }] : []),
      { role: "user", content: req.prompt },
    ];
    const response = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({ model: cleanModelId(this.baseUrl, this.model), messages, max_tokens: req.maxTokens, temperature: req.temperature }),
    });
    if (!response.ok) throw await httpError(this.label, response);
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    return {
      text: data.choices?.[0]?.message?.content ?? "",
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
    };
  }

  async check(): Promise<void> {
    if (!this.canInfer()) {
      throw new Error("No OpenAI API key found. Set the OPENAI_API_KEY environment variable (or the variable named in apiKeyEnv) and retry.");
    }
    const service = knownService(this.baseUrl);
    if (service && !this.apiKey) {
      throw new Error(`${service.name} needs an API key. Paste it here${service.env[0] ? `, or set ${service.env[0]} in your environment` : ""}. Get one at ${service.keyUrl}`);
    }
    await this.resolveBase();
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/models`, { headers: this.headers() });
    } catch (error) {
      const msg = errorText(error);
      if (isConnectionError(msg)) {
        throw new Error(`Cannot reach the AI server at ${this.baseUrl}. Make sure it is running and the address is correct.`);
      }
      throw new Error(`Cannot reach the AI server at ${this.baseUrl}: ${msg}`);
    }
    const body = response.ok ? "" : await response.text().catch(() => "");
    const from = this.keyEnv ? ` (the key in ${this.keyEnv})` : "";
    if (response.status === 401 || response.status === 403 || (response.status === 400 && /api[ _-]?key/i.test(body))) {
      throw new Error(`${this.label} rejected the API key${from}. Check that the key is correct and still active.${service ? ` Keys: ${service.keyUrl}` : ""}`);
    }
    if (response.status === 404) {
      throw new Error(service
        ? `${service.name} didn't answer at ${this.baseUrl}. Its address is ${service.base}`
        : `${this.baseUrl} doesn't look like an OpenAI-compatible server (no /models endpoint). Check the address — it usually ends in /v1.`);
    }
    if (!response.ok) {
      throw new Error(`${this.label} returned an error (${response.status} ${response.statusText})${body ? `: ${body.replace(/\s+/g, " ").slice(0, 200)}` : "."}`);
    }
    const data = (await response.json().catch(() => ({}))) as { data?: Array<{ id?: string }> };
    const ids = data.data?.map((m) => cleanModelId(this.baseUrl, m.id ?? "")).filter(Boolean) ?? [];
    if (ids.length > 0 && !ids.includes(cleanModelId(this.baseUrl, this.model))) {
      throw new Error(`Model "${this.model}" is not available on ${this.baseUrl}. Available models: ${ids.slice(0, 15).join(", ")}`);
    }
  }
}

// ─── Anthropic ──────────────────────────────────────────────────────────────

export class AnthropicProvider extends BaseProvider {
  readonly name = "anthropic";
  private apiKey: string;
  private baseUrl: string;
  private compat = new ClaudeCompat();

  constructor(config: LLMConfig) {
    super(config, PROVIDER_DEFAULTS.anthropic.model);
    this.apiKey = resolveApiKey(config, "ANTHROPIC_API_KEY", "api.anthropic.com");
    this.baseUrl = (config.baseUrl || "https://api.anthropic.com").replace(/\/+$/, "");
  }

  protected canInfer(): boolean {
    return Boolean(this.apiKey);
  }

  protected async request(req: ProviderRequest): Promise<ProviderResponse> {
    return this.compat.run(req, async (body) => {
      const response = await fetch(`${this.baseUrl}/v1/messages`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": this.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({ model: this.model, ...body }),
      });
      if (!response.ok) throw await httpError("Anthropic", response);
      return (await response.json()) as ClaudeMessage;
    });
  }

  async check(): Promise<void> {
    if (!this.apiKey) {
      throw new Error("No Anthropic API key found. Set the ANTHROPIC_API_KEY environment variable (or the variable named in apiKeyEnv) and retry.");
    }
    try {
      await this.request({ prompt: "ping", maxTokens: 5, temperature: 0 });
    } catch (error) {
      const msg = errorText(error);
      if (/\b401\b|\b403\b/.test(msg)) throw new Error("Your Anthropic API key was rejected. Check that it is correct and still active.");
      if (/\b404\b|not_found/.test(msg)) throw new Error(`Model "${this.model}" was not found. Check the model name.`);
      if (isConnectionError(msg)) throw new Error("Cannot reach the Anthropic API. Check your internet connection.");
      throw new Error(`Anthropic check failed: ${msg}`);
    }
  }
}

// ─── Ollama ─────────────────────────────────────────────────────────────────

export class OllamaProvider extends BaseProvider {
  readonly name = "ollama";
  private host: string;
  private healthChecked = false;

  constructor(config: LLMConfig) {
    super(config, PROVIDER_DEFAULTS.ollama.model);
    this.host = (config.host || process.env["OLLAMA_HOST"] || "http://localhost:11434").replace(/\/+$/, "");
  }

  protected async beforeInfer(): Promise<void> {
    if (!this.healthChecked) {
      await this.check();
      this.healthChecked = true;
    }
  }

  protected async request(req: ProviderRequest): Promise<ProviderResponse> {
    const messages = [
      ...(req.system ? [{ role: "system", content: req.system }] : []),
      { role: "user", content: req.prompt },
    ];
    const response = await fetch(`${this.host}/v1/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.model, messages, max_tokens: req.maxTokens, temperature: req.temperature }),
    });
    if (!response.ok) throw await httpError("Ollama", response);
    const data = (await response.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    return {
      text: data.choices?.[0]?.message?.content ?? "",
      inputTokens: data.usage?.prompt_tokens ?? 0,
      outputTokens: data.usage?.completion_tokens ?? 0,
    };
  }

  async check(): Promise<void> {
    // 1. Check if Ollama is running
    let tags: { models?: Array<{ name?: string }> };
    try {
      const response = await fetch(`${this.host}/api/tags`);
      if (!response.ok) {
        throw new Error(`Ollama returned ${response.status}`);
      }
      tags = (await response.json()) as { models?: Array<{ name?: string }> };
    } catch (error) {
      const msg = errorText(error);
      if (isConnectionError(msg)) {
        throw new Error(
          `Ollama is not running at ${this.host}. Start it with:\n  ollama serve\n\nOr install from: https://ollama.com`,
        );
      }
      throw new Error(`Cannot reach Ollama at ${this.host}: ${msg}`);
    }

    // 2. Check if the model is available
    const availableModels = tags.models?.map((m) => m.name ?? "") ?? [];
    const modelFound = availableModels.some(
      (name) => name === this.model || name.startsWith(`${this.model}:`) || name === `${this.model}:latest`,
    );

    if (!modelFound) {
      throw new Error(
        `Model "${this.model}" is not available locally. Pull it with:\n  ollama pull ${this.model}\n\nAvailable models: ${availableModels.join(", ") || "none"}`,
      );
    }
  }
}

// ─── Codex ──────────────────────────────────────────────────────────────────

export class CodexProvider extends BaseProvider {
  readonly name = "codex";
  private binary: string | null;

  constructor(config: LLMConfig) {
    super(config, CODEX_DEFAULT_MODEL);
    this.binary = findCodex();
  }

  protected async request(req: ProviderRequest): Promise<ProviderResponse> {
    if (!this.binary) throw new Error(mapCodexError(new Error("ENOENT")));
    return runCodex(this.binary, { model: this.model }, req.prompt, req.system);
  }

  async check(): Promise<void> {
    try {
      const res = await this.request({ prompt: "Reply with the single word: ok", maxTokens: 5, temperature: 0 });
      if (!res.text.trim()) throw new Error("Codex gave an empty answer.");
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(msg.startsWith("Codex isn't installed") ? msg : mapCodexError(error));
    }
  }
}

// ─── Noop ───────────────────────────────────────────────────────────────────

export class NoopLLMProvider implements LLMProvider {
  readonly name = "none";
  readonly model = "none";

  async infer(_prompt: string, _options?: InferOptions): Promise<string> {
    return "";
  }

  async check(): Promise<void> {}

  getTokenUsage(): TokenUsage {
    return { inputTokens: 0, outputTokens: 0, totalTokens: 0, callCount: 0, budgetTotal: null, budgetRemaining: null };
  }
}

export function createLLMProvider(config?: LLMConfig): LLMProvider {
  if (!config || !config.provider) return new NoopLLMProvider();
  switch (config.provider) {
    case "bedrock": return new BedrockProvider(config);
    case "openai": return new OpenAIProvider(config);
    case "anthropic": return new AnthropicProvider(config);
    case "ollama": return new OllamaProvider(config);
    case "codex": return new CodexProvider(config);
    case "none": return new NoopLLMProvider();
    default:
      throw new Error(`Unknown AI provider "${config.provider}". Valid providers: ${Object.keys(PROVIDER_DEFAULTS).join(", ")}`);
  }
}
