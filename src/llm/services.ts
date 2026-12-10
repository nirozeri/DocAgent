/**
 * Well-known hosted AI services with an OpenAI-compatible API. Any other
 * OpenAI-compatible address works too; knowing these lets DocAgent fix a
 * pasted address, find the usual API-key variable, and explain errors in
 * the service's own terms.
 *
 * To add a service: one entry here (a test checks the shape).
 */
export interface KnownService {
  id: string;
  name: string;
  host: string;
  /** The OpenAI-compatible base address (what /chat/completions and /models hang off). */
  base: string;
  /** Environment variables that usually hold the key, in order of preference. */
  env: string[];
  keyUrl: string;
  /** A prefix the service puts on model IDs in /models that /chat/completions doesn't need. */
  modelPrefix?: string;
}

export const KNOWN_SERVICES: KnownService[] = [
  { id: "gemini", name: "Google Gemini", host: "generativelanguage.googleapis.com", base: "https://generativelanguage.googleapis.com/v1beta/openai", env: ["GEMINI_API_KEY", "GOOGLE_API_KEY"], keyUrl: "https://aistudio.google.com/apikey", modelPrefix: "models/" },
  { id: "mistral", name: "Mistral", host: "api.mistral.ai", base: "https://api.mistral.ai/v1", env: ["MISTRAL_API_KEY"], keyUrl: "https://console.mistral.ai/api-keys" },
  { id: "groq", name: "Groq", host: "api.groq.com", base: "https://api.groq.com/openai/v1", env: ["GROQ_API_KEY"], keyUrl: "https://console.groq.com/keys" },
  { id: "openrouter", name: "OpenRouter", host: "openrouter.ai", base: "https://openrouter.ai/api/v1", env: ["OPENROUTER_API_KEY"], keyUrl: "https://openrouter.ai/keys" },
  { id: "deepseek", name: "DeepSeek", host: "api.deepseek.com", base: "https://api.deepseek.com/v1", env: ["DEEPSEEK_API_KEY"], keyUrl: "https://platform.deepseek.com/api_keys" },
  { id: "xai", name: "xAI Grok", host: "api.x.ai", base: "https://api.x.ai/v1", env: ["XAI_API_KEY"], keyUrl: "https://console.x.ai" },
  { id: "together", name: "Together AI", host: "api.together.xyz", base: "https://api.together.xyz/v1", env: ["TOGETHER_API_KEY"], keyUrl: "https://api.together.ai/settings/api-keys" },
  { id: "openai", name: "OpenAI", host: "api.openai.com", base: "https://api.openai.com/v1", env: ["OPENAI_API_KEY"], keyUrl: "https://platform.openai.com/api-keys" },
];

function hostOf(url: string | undefined): string {
  try { return url ? new URL(url).hostname.toLowerCase() : ""; } catch { return ""; }
}

export function knownService(url: string | undefined): KnownService | undefined {
  const host = hostOf(url);
  return host ? KNOWN_SERVICES.find((s) => s.host === host) : undefined;
}

/** The API key for a known service from its usual environment variable — only ever sent to that service's own host. */
export function serviceKeyFromEnv(url: string | undefined): { key: string; env: string } | null {
  const service = knownService(url);
  for (const env of service?.env ?? []) {
    const key = process.env[env];
    if (key) return { key, env };
  }
  return null;
}

/**
 * Tidy an address the way people paste it: add the scheme, drop a trailing
 * endpoint (/chat/completions, /models…) and slashes, and use a known
 * service's own base address when only its host (or part of the path) was given.
 */
export function normalizeBaseUrl(input: string): string {
  let url = input.trim().replace(/^["']|["']$/g, "");
  if (!url) return url;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(url)) url = (/^(localhost|127\.|0\.0\.0\.0|\[::1\])/i.test(url) ? "http://" : "https://") + url;
  url = url.replace(/[?#].*$/, "").replace(/\/+$/, "");
  url = url.replace(/\/(chat\/completions|completions|responses|embeddings|models)$/i, "");
  const service = knownService(url);
  if (service && service.base.startsWith(url)) return service.base;
  return url;
}

/** Model IDs as the chat endpoint wants them ("models/gemini-2.5-flash" → "gemini-2.5-flash"). */
export function cleanModelId(url: string | undefined, id: string): string {
  const prefix = knownService(url)?.modelPrefix;
  return prefix && id.startsWith(prefix) ? id.slice(prefix.length) : id;
}
