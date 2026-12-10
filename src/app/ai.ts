import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LLMConfig } from "../models/index.js";
import { PROVIDER_DEFAULTS, createLLMProvider, resolveOpenAiBase, type ProviderName } from "../llm/index.js";
import { KNOWN_SERVICES, cleanModelId, knownService, serviceKeyFromEnv } from "../llm/services.js";
import { CODEX_DEFAULT_MODEL, codexSetup, findCodex } from "../llm/codex.js";

/**
 * Everything the setup screens (terminal and browser) need to offer an AI:
 * what's ready on this machine, which models can be used, and a connection test.
 * All wording here is shown to people who may never have heard of "Ollama" or "Bedrock".
 */

/** Identifies one option on the setup screen. One provider can appear more than once (e.g. two local servers). */
export type AiId = string;

/** What the user may need to fill in to use an option. */
export type SetupField = "region" | "baseUrl" | "apiKey";

export interface AiOption {
  id: AiId;
  provider: ProviderName | "none";
  /** available → found on this computer or account, usable now · other → listed under "Configure other providers". */
  section: "available" | "other";
  /** local → runs on this computer, so the code never leaves it · cloud → sent to an online service. */
  where?: "local" | "cloud";
  title: string;
  subtitle: string;
  /** ready → works now · fixable → DocAgent can finish the setup · setup → the user must do something first. */
  status: "ready" | "fixable" | "setup";
  statusText: string;
  /** For "fixable": what DocAgent offers to do. */
  fix?: "start-ollama" | "download-model";
  /** Connection settings found while looking around (e.g. a local server's address). */
  preset?: Partial<LLMConfig>;
  /** What the user fills in. `apiKey` is only asked for when no key was found. */
  fields?: SetupField[];
  /** Models found while looking around — no second lookup needed. */
  models?: ModelOption[];
  /** For options that need setup: what to do, in plain words. */
  help?: { text: string; link?: string };
}

export interface ModelOption {
  id: string;
  title: string;
  subtitle?: string;
  recommended?: boolean;
}

export const RECOMMENDED_OLLAMA_MODEL = { id: PROVIDER_DEFAULTS.ollama.model, size: "4.7 GB" };

const OLLAMA_HOST = () => (process.env["OLLAMA_HOST"] ?? "http://localhost:11434").replace(/\/+$/, "");

const PRIVATE = "Free and private — your code never leaves this computer.";

/**
 * Providers that can be set up by hand, in the order they're offered. To add a
 * provider: implement it in src/llm, then add an entry here. When `detect`
 * finds it already set up, it's listed under "Ready to use" instead.
 */
export const PROVIDER_CATALOG: Array<Omit<AiOption, "section" | "status" | "statusText"> & {
  provider: ProviderName;
  needs: string;
  detect?: () => Promise<string | null>;
}> = [
  {
    id: "bedrock",
    provider: "bedrock",
    where: "cloud",
    title: "Claude through your AWS account",
    subtitle: "Best quality and fast. Billed to your AWS account.",
    needs: "Sign in to AWS",
    fields: ["region"],
    help: { text: "Sign in to AWS on this computer — for example run  aws sso login  in a terminal — then check again." },
    detect: async () => (await awsSignedIn()) ? "Signed in to AWS" : null,
  },
  {
    id: "anthropic",
    provider: "anthropic",
    where: "cloud",
    title: "Claude with an Anthropic API key",
    subtitle: "Best quality and fast. Billed to your Anthropic account.",
    needs: "Paste an API key",
    fields: ["apiKey"],
    help: { text: "Create an API key in the Anthropic console and paste it here. It's used for this session only and never saved.", link: "https://console.anthropic.com/settings/keys" },
    detect: async () => process.env["ANTHROPIC_API_KEY"] ? "API key found (ANTHROPIC_API_KEY)" : null,
  },
  {
    id: "openai",
    provider: "openai",
    where: "cloud",
    title: "OpenAI",
    subtitle: "GPT models. Billed to your OpenAI account.",
    needs: "Paste an API key",
    fields: ["apiKey"],
    help: { text: "Create an API key on the OpenAI platform and paste it here. It's used for this session only and never saved.", link: "https://platform.openai.com/api-keys" },
    detect: async () => process.env["OPENAI_API_KEY"] ? "API key found (OPENAI_API_KEY)" : null,
  },
  {
    id: "codex",
    provider: "codex",
    where: "cloud",
    title: "Codex on this computer",
    subtitle: "Uses the Codex app you already have, with its own sign-in and model. Slower than the options above — Codex adds its own instructions to every request.",
    needs: "Install Codex",
    help: { text: "Install Codex (npm install -g @openai/codex) and sign in with  codex login  in a terminal, then check again.", link: "https://github.com/openai/codex" },
    detect: async () => {
      if (!findCodex()) return null;
      const { model, provider } = codexSetup();
      return `Codex found${model ? ` — ${model}` : ""}${provider ? ` via ${provider}` : ""}`;
    },
  },
  {
    id: "custom",
    provider: "openai",
    title: "Another OpenAI-compatible server",
    subtitle: "Gemini, Mistral, Groq, OpenRouter, DeepSeek, LM Studio, vLLM, LiteLLM or a company AI gateway — anything that speaks the OpenAI API.",
    needs: "Type the server address",
    fields: ["baseUrl", "apiKey"],
    help: { text: "Paste the server's address — for example https://generativelanguage.googleapis.com/v1beta/openai for Gemini, or http://localhost:1234/v1. The host name alone works for well-known services. An API key is only needed if the server asks for one." },
  },
];

/** OpenAI-compatible apps people commonly run on their own computer, found by their usual port. */
const LOCAL_SERVERS = [
  { name: "LM Studio", port: 1234 },
  { name: "Jan", port: 1337 },
  { name: "LiteLLM", port: 4000 },
  { name: "GPT4All", port: 4891 },
  { name: "text-generation-webui", port: 5000 },
  { name: "KoboldCpp", port: 5001 },
  { name: "vLLM", port: 8000 },
  { name: "llama.cpp", port: 8080 },
];

/** An AI tool found on this computer that DocAgent can't call directly, and what that means. */
export interface FoundApp {
  name: string;
  /** "aws" → it uses your AWS sign-in, which DocAgent uses too · "chat" → a chat app other programs can't use. */
  kind: "aws" | "chat" | "cli";
  note: string;
}

/**
 * AI apps and coding agents installed here. Their logins can't be borrowed,
 * but saying what was found (and which option gives the same access) beats
 * silently not listing them.
 */
export function findAiApps(opts: { home?: string; pathDirs?: string[]; apps?: string } = {}): FoundApp[] {
  const home = opts.home ?? os.homedir();
  const appsDir = opts.apps ?? "/Applications";
  const dirs = opts.pathDirs ?? (process.env["PATH"] ?? "").split(path.delimiter).concat([path.join(home, ".toolbox", "bin"), path.join(home, ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"]);
  const onPath = (bin: string) => dirs.some((d) => d && fs.existsSync(path.join(d, process.platform === "win32" ? bin + ".exe" : bin)));
  const read = (file: string) => { try { return fs.readFileSync(file, "utf-8"); } catch { return ""; } };
  const found: FoundApp[] = [];

  if (onPath("claude")) {
    const settings = read(path.join(home, ".claude", "settings.json"));
    const bedrock = /CLAUDE_CODE_USE_BEDROCK/.test(settings) || process.env["CLAUDE_CODE_USE_BEDROCK"] === "1";
    found.push(bedrock
      ? { name: "Claude Code", kind: "aws", note: "Uses Claude through Amazon Bedrock. Pick “Claude through your AWS account” for the same models." }
      : { name: "Claude Code", kind: "cli", note: "Its sign-in can't be shared with other programs. Use “Claude through your AWS account” or an Anthropic API key." });
  }
  if (findCodex({ home, pathDirs: dirs })) {
    found.push({ name: "Codex", kind: "cli", note: "DocAgent can use it: pick “Codex on this computer”. It runs Codex with its own sign-in and model." });
  }
  const chat = [
    { app: "Claude.app", name: "Claude desktop app", alt: "“Claude through your AWS account” or an Anthropic API key" },
    { app: "ChatGPT.app", name: "ChatGPT desktop app", alt: "an OpenAI API key" },
  ];
  for (const c of chat) {
    if (fs.existsSync(path.join(appsDir, c.app))) found.push({ name: c.name, kind: "chat", note: `A chat app — other programs can't use its subscription. Use ${c.alt}.` });
  }
  return found;
}

/** Everything a scan looks at, in plain words — shown so people know what "rescan" covers. */
export function scanPlaces(): string[] {
  return [
    `Ollama (${OLLAMA_HOST().replace(/^https?:\/\//, "")})`,
    ...LOCAL_SERVERS.map((s) => `${s.name} (port ${s.port})`),
    "AWS sign-in (Bedrock)",
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "Claude Code, Codex, Claude and ChatGPT apps",
  ];
}

/** Looks around this computer and account, and lists every way to get the explanations written. */
export async function detectAiOptions(): Promise<AiOption[]> {
  const [ollama, servers, catalog] = await Promise.all([
    ollamaStatus(),
    findLocalServers(),
    Promise.all(PROVIDER_CATALOG.map(async ({ needs, detect, ...entry }) => {
      const found = detect ? await detect().catch(() => null) : null;
      return found
        ? { ...entry, section: "available" as const, status: "ready" as const, statusText: `Ready — ${found}`, fields: entry.fields?.filter((f) => f !== "apiKey") }
        : { ...entry, section: "other" as const, status: "setup" as const, statusText: needs };
    })),
  ]);

  const ollamaOpt: AiOption = {
    id: "ollama",
    provider: "ollama",
    where: "local",
    title: "Free AI on this computer (Ollama)",
    subtitle: ollama.models.length
      ? `${PRIVATE} Slower on big projects. Installed: ${listNames(ollama.models.map((m) => m.name))}.`
      : `${PRIVATE} Slower on big projects.`,
    ...ollamaOption(ollama),
  };
  const none: AiOption = {
    id: "none",
    provider: "none",
    section: "available",
    title: "No AI",
    subtitle: "Instant. Maps out your code and keeps existing comments, but doesn't write explanations.",
    status: "ready",
    statusText: "Always available",
  };

  const local = [ollamaOpt, ...servers];
  const services = knownServiceOptions();
  const isCustom = (o: AiOption) => o.id === "custom";
  return [
    ...local.filter((o) => o.section === "available"),
    ...catalog.filter((o) => o.section === "available"),
    ...services.filter((o) => o.section === "available"),
    none,
    // Set up another: the big providers, then the known services, then "any address".
    ...catalog.filter((o) => o.section === "other" && !isCustom(o)),
    ...services.filter((o) => o.section === "other"),
    ...catalog.filter((o) => o.section === "other" && isCustom(o)),
    ...local.filter((o) => o.section === "other"),
  ];
}

/** The option used last time if it's still usable, else the first ready one. */
export function pickDefaultAi(options: AiOption[], last?: Partial<LLMConfig>): AiId {
  const usable = options.filter((o) => o.section === "available");
  const lastOption = last && usable.find((o) => o.provider === last.provider && (o.preset?.baseUrl ?? "") === (last.baseUrl ?? ""));
  if (lastOption) return lastOption.id;
  return (usable.find((o) => o.status === "ready" && o.provider !== "none") ?? usable.find((o) => o.provider === "none")!).id;
}

/**
 * Hosted services (Gemini, Mistral, Groq…) whose API key is already in the
 * environment: ready to pick, like an Anthropic or OpenAI key. The key is
 * read by the provider itself and only sent to that service.
 */
function knownServiceOptions(): AiOption[] {
  return KNOWN_SERVICES.filter((svc) => svc.id !== "openai").map((svc): AiOption => {
    const found = serviceKeyFromEnv(svc.base);
    const base = { id: `service:${svc.id}`, provider: "openai" as const, where: "cloud" as const, title: svc.name, subtitle: `Billed to your ${svc.name} account.`, preset: { baseUrl: svc.base } };
    return found
      ? { ...base, section: "available", status: "ready", statusText: `Ready — API key found (${found.env})` }
      : {
          ...base, section: "other", status: "setup", statusText: "Paste an API key", fields: ["apiKey"],
          help: { text: `Create an API key for ${svc.name} and paste it here (or set ${svc.env[0]} before starting DocAgent). It's used for this session only and never saved.`, link: svc.keyUrl },
        };
  });
}

async function findLocalServers(): Promise<AiOption[]> {
  const found = await Promise.all(LOCAL_SERVERS.map(async ({ name, port }): Promise<AiOption | null> => {
    const baseUrl = `http://127.0.0.1:${port}/v1`;
    const ids = await openaiModelIds(baseUrl, 800).catch(() => null);
    if (!ids?.length) return null;
    return {
      id: `local:${port}`,
      provider: "openai",
      section: "available",
      where: "local",
      title: `${name} on this computer`,
      subtitle: `${PRIVATE} Loaded: ${listNames(ids)}.`,
      status: "ready",
      statusText: `Ready — found at ${baseUrl}`,
      preset: { baseUrl },
      models: ids.map((id, i) => ({ id, title: id, recommended: i === 0 })),
    };
  }));
  return found.filter((o): o is AiOption => o !== null);
}

function listNames(names: string[], max = 3): string {
  return names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} and ${names.length - max} more`;
}

// ─── Models ──────────────────────────────────────────────────────────────────

export async function listModels(provider: ProviderName | "none", cfg: Partial<LLMConfig> = {}): Promise<ModelOption[]> {
  switch (provider) {
    case "ollama": return ollamaModels(await ollamaInstalledModels(cfg.host));
    case "bedrock": return bedrockModels(cfg.region ?? defaultRegion());
    case "anthropic": return claudeChoices((family, version) => `claude-${family}-${version}`);
    case "openai": return openaiModels(cfg.baseUrl, cfg.apiKey);
    case "codex": return codexModels();
    default: return [];
  }
}

/** Codex's own model is the one to use; another one can be typed in. */
function codexModels(): ModelOption[] {
  const { model, provider } = codexSetup();
  return [{ id: CODEX_DEFAULT_MODEL, title: model ? `Codex's model: ${model}` : "Codex's own model", subtitle: provider ? `as set up in Codex (${provider})` : "as set up in Codex", recommended: true }];
}

export function defaultRegion(): string {
  return process.env["AWS_REGION"] ?? process.env["AWS_DEFAULT_REGION"] ?? "us-east-1";
}

const FAMILY_TEXT: Record<string, { subtitle: string; rank: number }> = {
  sonnet: { subtitle: "Best balance of quality and speed", rank: 0 },
  haiku: { subtitle: "Fastest and cheapest", rank: 1 },
  opus: { subtitle: "Most thorough — slower and pricier", rank: 2 },
};

const LATEST_CLAUDE = "5-5";

function claudeChoices(id: (family: string, version: string) => string): ModelOption[] {
  return Object.entries(FAMILY_TEXT).map(([family, t]) => ({
    id: id(family, LATEST_CLAUDE),
    title: `Claude ${capitalize(family)} ${LATEST_CLAUDE.replace("-", ".")}`,
    subtitle: t.subtitle,
    recommended: family === "sonnet",
  }));
}

/**
 * Claude models the account can call in this region, newest per family.
 * Falls back to the current models when listing isn't permitted.
 */
async function bedrockModels(region: string): Promise<ModelOption[]> {
  const fallback = claudeChoices((family, version) => `global.anthropic.claude-${family}-${version}`);
  try {
    const { BedrockClient, ListInferenceProfilesCommand } = await import("@aws-sdk/client-bedrock");
    const client = new BedrockClient({ region });
    const ids: string[] = [];
    let nextToken: string | undefined;
    do {
      const page = await client.send(new ListInferenceProfilesCommand({ maxResults: 100, nextToken }));
      for (const p of page.inferenceProfileSummaries ?? []) {
        if (p.status === "ACTIVE" && p.inferenceProfileId) ids.push(p.inferenceProfileId);
      }
      nextToken = page.nextToken;
    } while (nextToken);
    const picked = pickNewestClaude(ids);
    return picked.length ? picked : fallback;
  } catch {
    return fallback;
  }
}

/** From inference-profile IDs, keep the newest model of each family (global profiles preferred). */
export function pickNewestClaude(ids: string[]): ModelOption[] {
  const best = new Map<string, { id: string; version: number[]; global: boolean }>();
  for (const id of ids) {
    const m = id.match(/^(global|us|eu|apac|[a-z]{2})\.anthropic\.claude-(sonnet|haiku|opus)-(\d+)(?:-(\d{1,2}))?(?:-(\d{8}))?(?:-v\d+(?::\d+)?)?$/);
    if (!m) continue;
    const [, scope, family, major, minor] = m;
    const version = [Number(major), Number(minor ?? 0)];
    const global = scope === "global";
    const cur = best.get(family!);
    const newer = !cur || compareVersion(version, cur.version) > 0;
    const sameButGlobal = cur && compareVersion(version, cur.version) === 0 && global && !cur.global;
    if (newer || sameButGlobal) best.set(family!, { id, version, global });
  }
  return [...best.entries()]
    .sort((a, b) => FAMILY_TEXT[a[0]]!.rank - FAMILY_TEXT[b[0]]!.rank)
    .map(([family, b]) => ({
      id: b.id,
      title: `Claude ${capitalize(family)} ${b.version[0]}${b.version[1] ? `.${b.version[1]}` : ""}`,
      subtitle: FAMILY_TEXT[family]!.subtitle,
      recommended: family === "sonnet",
    }));
}

function compareVersion(a: number[], b: number[]): number {
  return a[0]! - b[0]! || a[1]! - b[1]!;
}

/** For your own server: the models it has loaded (empty if it can't say — the user types one). For OpenAI: the usual picks. */
async function openaiModels(baseUrl?: string, apiKey?: string): Promise<ModelOption[]> {
  if (baseUrl) {
    const key = apiKey || serviceKeyFromEnv(baseUrl)?.key;
    const base = await resolveOpenAiBase(baseUrl, key);
    const ids = await openaiModelIds(base, 4000, key).catch(() => []);
    return ids.map((id, i) => ({ id, title: id, recommended: i === 0 }));
  }
  return [
    { id: "gpt-4o-mini", title: "GPT-4o mini", subtitle: "Fast and cheap", recommended: true },
    { id: "gpt-4o", title: "GPT-4o", subtitle: "Higher quality, pricier" },
  ];
}

/** Chat models an OpenAI-compatible server reports (embedding models are left out). */
async function openaiModelIds(baseUrl: string, timeoutMs: number, apiKey?: string): Promise<string[]> {
  const res = await fetch(`${baseUrl.replace(/\/+$/, "")}/models`, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { data?: Array<{ id?: string }> };
  return (data.data ?? []).map((m) => cleanModelId(baseUrl, m.id ?? "")).filter((id) => id && !/embed|tts|whisper|imagen|veo|aqa/i.test(id));
}

export function ollamaModels(installed: Array<{ name: string; size: number }>): ModelOption[] {
  const scored = installed.map((m) => ({ ...m, score: ollamaScore(m.name) }));
  const best = [...scored].sort((a, b) => b.score - a.score)[0];
  return scored.map((m) => ({
    id: m.name,
    title: m.name,
    subtitle: `${(m.size / 1e9).toFixed(1)} GB${paramBillions(m.name) && paramBillions(m.name)! < 3 ? " · small, so explanations are simpler" : ""}`,
    recommended: m === best,
  }));
}

/** Prefer code models, then bigger ones up to what a laptop runs comfortably. */
function ollamaScore(name: string): number {
  const b = paramBillions(name) ?? 7;
  return (/coder|code/i.test(name) ? 100 : 0) + (b <= 16 ? b : 16 - (b - 16));
}

export function paramBillions(model: string): number | undefined {
  const m = model.match(/(\d+(?:\.\d+)?)b\b/i);
  return m ? Number(m[1]) : undefined;
}

// ─── Connection test ─────────────────────────────────────────────────────────

/** Makes one tiny request. Resolves with a plain-language error message, or null when it works. */
export async function testConnection(llm: LLMConfig): Promise<string | null> {
  try {
    await createLLMProvider(llm).check();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

// ─── Ollama helpers ──────────────────────────────────────────────────────────

interface OllamaStatus { installed: boolean; running: boolean; models: Array<{ name: string; size: number }> }

async function ollamaStatus(): Promise<OllamaStatus> {
  const models = await ollamaInstalledModels().catch(() => null);
  return { installed: models !== null || ollamaBinary() !== null, running: models !== null, models: models ?? [] };
}

function ollamaOption(s: OllamaStatus): Pick<AiOption, "section" | "status" | "statusText" | "fix" | "help"> {
  if (s.running && s.models.length) return { section: "available", status: "ready", statusText: `Ready — ${s.models.length} model${s.models.length === 1 ? "" : "s"} installed` };
  if (s.running) return { section: "available", status: "fixable", fix: "download-model", statusText: `Needs a one-time download (${RECOMMENDED_OLLAMA_MODEL.size}) — I can do it for you` };
  if (s.installed) return { section: "available", status: "fixable", fix: "start-ollama", statusText: "Installed but not running — I can start it" };
  return {
    section: "other",
    status: "setup",
    statusText: "Install the free Ollama app",
    help: { text: "Download Ollama, open it once, then check again. DocAgent will offer to download a good model for you.", link: "https://ollama.com" },
  };
}

export async function ollamaInstalledModels(host = OLLAMA_HOST()): Promise<Array<{ name: string; size: number }>> {
  const res = await fetch(`${host}/api/tags`, { signal: AbortSignal.timeout(2000) });
  if (!res.ok) throw new Error(`Ollama returned ${res.status}`);
  const data = (await res.json()) as { models?: Array<{ name?: string; size?: number }> };
  return (data.models ?? []).filter((m) => m.name).map((m) => ({ name: m.name!, size: m.size ?? 0 }));
}

export function ollamaBinary(): string | null {
  const dirs = (process.env["PATH"] ?? "").split(path.delimiter).concat(["/opt/homebrew/bin", "/usr/local/bin", "/Applications/Ollama.app/Contents/Resources"]);
  for (const dir of dirs) {
    const candidate = path.join(dir, process.platform === "win32" ? "ollama.exe" : "ollama");
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** Start `ollama serve` in the background and wait until it answers. */
export async function startOllama(): Promise<void> {
  const bin = ollamaBinary();
  if (!bin) throw new Error("Ollama isn't installed. Get it free from https://ollama.com, then try again.");
  const child = spawn(bin, ["serve"], { detached: true, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (await ollamaInstalledModels().then(() => true, () => false)) return;
  }
  throw new Error("Ollama didn't start. Open the Ollama app once, then try again.");
}

/** Download a model, reporting progress as 0–100. */
export async function downloadOllamaModel(model: string, onProgress: (percent: number) => void): Promise<void> {
  const res = await fetch(`${OLLAMA_HOST()}/api/pull`, { method: "POST", body: JSON.stringify({ model, stream: true }) });
  if (!res.ok || !res.body) throw new Error(`The download couldn't start (Ollama said ${res.status}).`);
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
    buffer += decoder.decode(chunk, { stream: true });
    let nl: number;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line) as { status?: string; total?: number; completed?: number; error?: string };
      if (msg.error) throw new Error(`The download failed: ${msg.error}`);
      if (msg.total && msg.completed) onProgress(Math.min(99, Math.round((msg.completed / msg.total) * 100)));
      if (msg.status === "success") onProgress(100);
    }
  }
}

// ─── AWS ─────────────────────────────────────────────────────────────────────

/** True when the AWS SDK can find credentials (env, profile, SSO…) — no request is made. */
async function awsSignedIn(): Promise<boolean> {
  try {
    const { BedrockClient } = await import("@aws-sdk/client-bedrock");
    const client = new BedrockClient({ region: defaultRegion() });
    const creds = await Promise.race([
      client.config.credentials(),
      new Promise<null>((r) => setTimeout(() => r(null), 3000).unref()),
    ]);
    return Boolean(creds && "accessKeyId" in creds && creds.accessKeyId);
  } catch {
    return false;
  }
}

// ─── Labels ──────────────────────────────────────────────────────────────────

/** "Claude Sonnet 5.5 via AWS", "qwen2.5-coder:7b on this computer", "No AI". */
export function aiLabel(llm?: LLMConfig): string {
  if (!llm || llm.provider === "none") return "No AI — structure and existing comments only";
  const model = llm.model || PROVIDER_DEFAULTS[llm.provider as ProviderName]?.model || "";
  const friendly = friendlyModelName(model);
  switch (llm.provider) {
    case "bedrock": return `${friendly} via AWS`;
    case "ollama": return `${friendly} on this computer`;
    case "anthropic": return `${friendly} via Anthropic`;
    case "codex": return model === CODEX_DEFAULT_MODEL ? `Codex${codexSetup().model ? ` (${codexSetup().model})` : ""}` : `${friendly} via Codex`;
    default:
      if (!llm.baseUrl) return `${friendly} via OpenAI`;
      if (knownService(llm.baseUrl)) return `${friendly} via ${knownService(llm.baseUrl)!.name}`;
      return /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])[:/]/.test(llm.baseUrl) ? `${friendly} on this computer` : `${friendly} at ${llm.baseUrl}`;
  }
}

export function friendlyModelName(model: string): string {
  const m = model.match(/claude-(sonnet|haiku|opus)-(\d+)(?:-(\d{1,2}))?(?:-\d{8}|\b)/);
  if (m) return `Claude ${capitalize(m[1]!)} ${m[2]}${m[3] ? `.${m[3]}` : ""}`;
  return model;
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}
