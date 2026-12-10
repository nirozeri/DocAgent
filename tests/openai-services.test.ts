import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { KNOWN_SERVICES, cleanModelId, knownService, normalizeBaseUrl, serviceKeyFromEnv } from "../src/llm/services.js";
import { createLLMProvider, resolveOpenAiBase } from "../src/llm/index.js";
import { aiLabel, detectAiOptions, listModels, testConnection } from "../src/app/ai.js";

describe("pasted OpenAI-compatible addresses", () => {
  it("tidies what people paste", () => {
    expect(normalizeBaseUrl("generativelanguage.googleapis.com")).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(normalizeBaseUrl("https://generativelanguage.googleapis.com/v1beta/openai/")).toBe("https://generativelanguage.googleapis.com/v1beta/openai");
    expect(normalizeBaseUrl("https://api.mistral.ai")).toBe("https://api.mistral.ai/v1");
    expect(normalizeBaseUrl("https://api.groq.com/openai/v1/chat/completions")).toBe("https://api.groq.com/openai/v1");
    expect(normalizeBaseUrl(" 'localhost:1234/v1/models' ")).toBe("http://localhost:1234/v1");
    expect(normalizeBaseUrl("https://gateway.example.com/ai/v1?x=1")).toBe("https://gateway.example.com/ai/v1");
  });

  it("knows each service's address, key variables and where to get a key", () => {
    for (const s of KNOWN_SERVICES) {
      expect(s.base.startsWith(`https://${s.host}/`)).toBe(true);
      expect(s.env.length).toBeGreaterThan(0);
      expect(s.keyUrl).toMatch(/^https:\/\//);
      expect(knownService(s.base)?.id).toBe(s.id);
    }
    expect(knownService("https://generativelanguage.googleapis.com.evil.example/v1")).toBeUndefined();
  });

  it("strips Gemini's model prefix only for Gemini", () => {
    expect(cleanModelId("https://generativelanguage.googleapis.com/v1beta/openai", "models/gemini-2.5-flash")).toBe("gemini-2.5-flash");
    expect(cleanModelId("https://gateway.example.com/v1", "models/x")).toBe("models/x");
  });
});

describe("keys from the environment", () => {
  const saved = { ...process.env };
  afterEach(() => { for (const k of ["GEMINI_API_KEY", "GOOGLE_API_KEY", "MISTRAL_API_KEY"]) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it("only uses a service's key for that service's own host", () => {
    process.env["GEMINI_API_KEY"] = "g-key";
    expect(serviceKeyFromEnv("https://generativelanguage.googleapis.com/v1beta/openai")).toEqual({ key: "g-key", env: "GEMINI_API_KEY" });
    expect(serviceKeyFromEnv("https://gateway.example.com/v1")).toBeNull();
    expect(serviceKeyFromEnv("https://api.mistral.ai/v1")).toBeNull();
  });

  it("lists every known service, and as ready when its key is set", async () => {
    delete process.env["GEMINI_API_KEY"]; delete process.env["GOOGLE_API_KEY"];
    // Without a key it's still offered, under "Set up another", asking only for the key.
    expect((await detectAiOptions()).find((o) => o.id === "service:gemini")).toMatchObject({ section: "other", status: "setup", fields: ["apiKey"], preset: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" } });
    process.env["MISTRAL_API_KEY"] = "m-key";
    const mistral = (await detectAiOptions()).find((o) => o.id === "service:mistral");
    expect(mistral).toMatchObject({ section: "available", status: "ready", provider: "openai", preset: { baseUrl: "https://api.mistral.ai/v1" } });
    expect(mistral!.statusText).toContain("MISTRAL_API_KEY");
  }, 30_000);

  it("says a known service needs a key before calling it", async () => {
    delete process.env["GEMINI_API_KEY"]; delete process.env["GOOGLE_API_KEY"];
    const problem = await testConnection({ provider: "openai", model: "gemini-2.5-flash", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" });
    expect(problem).toMatch(/Google Gemini needs an API key.*GEMINI_API_KEY.*aistudio/);
  });

  it("names the service in labels", () => {
    expect(aiLabel({ provider: "openai", model: "gemini-2.5-flash", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai" })).toBe("gemini-2.5-flash via Google Gemini");
  });
});

describe("a server that answers under /v1 when given its bare address", () => {
  let server: http.Server;
  let base: string;
  const seen: string[] = [];
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url}`);
      if (req.url === "/v1/models") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ data: [{ id: "local-coder" }, { id: "text-embed" }] })); }
      if (req.url === "/v1/chat/completions" && req.method === "POST") { res.writeHead(200, { "Content-Type": "application/json" }); return res.end(JSON.stringify({ choices: [{ message: { content: "hi" } }], usage: { prompt_tokens: 3, completion_tokens: 1 } })); }
      res.writeHead(404); res.end();
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("finds /v1, lists the chat models and answers", async () => {
    expect(await resolveOpenAiBase(base)).toBe(`${base}/v1`);
    expect((await listModels("openai", { baseUrl: base })).map((m) => m.id)).toEqual(["local-coder"]);
    expect(await testConnection({ provider: "openai", model: "local-coder", baseUrl: `${base}/chat/completions` })).toBeNull();
    const p = createLLMProvider({ provider: "openai", model: "local-coder", baseUrl: base });
    expect(await p.infer("hello")).toBe("hi");
    expect(seen).toContain("POST /v1/chat/completions");
  });
});
