import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createLLMProvider,
  OpenAIProvider,
  AnthropicProvider,
  OllamaProvider,
  BedrockProvider,
  NoopLLMProvider,
  PROVIDER_DEFAULTS,
  mapBedrockError,
} from "../src/llm/index.js";

type FetchMock = ReturnType<typeof vi.fn>;

function jsonResponse(body: unknown, status = 200, statusText = "OK") {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: () => Promise.resolve(body),
    text: () => Promise.resolve(JSON.stringify(body)),
  });
}

function lastBody(mock: FetchMock, urlPart: string) {
  const call = mock.mock.calls.filter((c) => String(c[0]).includes(urlPart)).pop();
  expect(call).toBeDefined();
  return { url: String(call![0]), init: call![1], body: JSON.parse(call![1].body) };
}

describe("LLM providers", () => {
  let originalFetch: typeof global.fetch;
  const savedEnv = { ...process.env };

  beforeEach(() => {
    originalFetch = global.fetch;
    delete process.env["OPENAI_API_KEY"];
    delete process.env["ANTHROPIC_API_KEY"];
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...savedEnv };
    vi.restoreAllMocks();
  });

  describe("createLLMProvider", () => {
    it("creates each provider by name", () => {
      expect(createLLMProvider({ provider: "ollama", model: "m" })).toBeInstanceOf(OllamaProvider);
      expect(createLLMProvider({ provider: "bedrock", model: "m" })).toBeInstanceOf(BedrockProvider);
      expect(createLLMProvider({ provider: "openai", model: "m" })).toBeInstanceOf(OpenAIProvider);
      expect(createLLMProvider({ provider: "anthropic", model: "m" })).toBeInstanceOf(AnthropicProvider);
      expect(createLLMProvider(undefined)).toBeInstanceOf(NoopLLMProvider);
    });

    it("throws listing valid providers for unknown provider", () => {
      expect(() => createLLMProvider({ provider: "gemini", model: "x" })).toThrow(/ollama, bedrock, openai, anthropic/);
    });

    it("exposes name and model, falling back to defaults", () => {
      const p = createLLMProvider({ provider: "anthropic", model: "" });
      expect(p.name).toBe("anthropic");
      expect(p.model).toBe(PROVIDER_DEFAULTS.anthropic.model);
    });

    it("noop provider check resolves", async () => {
      const p = new NoopLLMProvider();
      await expect(p.check()).resolves.toBeUndefined();
      expect(p.name).toBe("none");
    });
  });

  describe("OpenAIProvider", () => {
    it("sends system prompt, maxTokens override and bearer key", async () => {
      process.env["OPENAI_API_KEY"] = "sk-test";
      const mock = vi.fn().mockImplementation(() =>
        jsonResponse({ choices: [{ message: { content: " hi " } }], usage: { prompt_tokens: 3, completion_tokens: 2 } }),
      );
      global.fetch = mock as unknown as typeof fetch;

      const p = new OpenAIProvider({ provider: "openai", model: "gpt-4o-mini" });
      const out = await p.infer("hello", { system: "be brief", maxTokens: 77 });

      expect(out).toBe("hi");
      const { url, init, body } = lastBody(mock, "/chat/completions");
      expect(url).toBe("https://api.openai.com/v1/chat/completions");
      expect(init.headers.Authorization).toBe("Bearer sk-test");
      expect(body.messages).toEqual([
        { role: "system", content: "be brief" },
        { role: "user", content: "hello" },
      ]);
      expect(body.max_tokens).toBe(77);
      expect(p.getTokenUsage().totalTokens).toBe(5);
    });

    it("defaults maxTokens to 1024", async () => {
      process.env["OPENAI_API_KEY"] = "sk-test";
      const mock = vi.fn().mockImplementation(() => jsonResponse({ choices: [{ message: { content: "x" } }] }));
      global.fetch = mock as unknown as typeof fetch;
      await new OpenAIProvider({ provider: "openai", model: "m" }).infer("p");
      expect(lastBody(mock, "/chat/completions").body.max_tokens).toBe(1024);
    });

    it("never sends OPENAI_API_KEY / ANTHROPIC_API_KEY to another server address", async () => {
      process.env["OPENAI_API_KEY"] = "sk-secret";
      process.env["ANTHROPIC_API_KEY"] = "ak-secret";
      const mock = vi.fn().mockImplementation((url: string) => jsonResponse(String(url).includes("/messages")
        ? { content: [{ type: "text", text: "x" }] }
        : { choices: [{ message: { content: "x" } }] }));
      global.fetch = mock as unknown as typeof fetch;

      await new OpenAIProvider({ provider: "openai", model: "m", baseUrl: "https://gateway.example.com/v1" }).infer("p");
      expect(lastBody(mock, "gateway.example.com").init.headers.Authorization).toBeUndefined();
      await new OpenAIProvider({ provider: "openai", model: "m", baseUrl: "https://api.openai.com.evil.test/v1" }).infer("p");
      expect(lastBody(mock, "evil.test").init.headers.Authorization).toBeUndefined();
      // Without a key of its own, the Anthropic provider doesn't call the proxy at all.
      await new AnthropicProvider({ provider: "anthropic", model: "m", baseUrl: "https://proxy.example.com" }).infer("p").catch(() => undefined);
      expect(mock.mock.calls.some((c) => String(c[0]).includes("proxy.example.com") && c[1]?.headers?.["x-api-key"] === "ak-secret")).toBe(false);

      // Explicitly asking for an env var still works.
      await new OpenAIProvider({ provider: "openai", model: "m", baseUrl: "https://gateway.example.com/v1", apiKeyEnv: "OPENAI_API_KEY" }).infer("p");
      expect(lastBody(mock, "gateway.example.com").init.headers.Authorization).toBe("Bearer sk-secret");
    });

    it("supports a custom baseUrl without an API key and apiKeyEnv", async () => {
      process.env["MY_KEY"] = "abc";
      const mock = vi.fn().mockImplementation(() => jsonResponse({ choices: [{ message: { content: "local" } }] }));
      global.fetch = mock as unknown as typeof fetch;

      const noKey = new OpenAIProvider({ provider: "openai", model: "m", baseUrl: "http://localhost:1234/v1/" });
      expect(await noKey.infer("p")).toBe("local");
      const first = lastBody(mock, "/chat/completions");
      expect(first.url).toBe("http://localhost:1234/v1/chat/completions");
      expect(first.init.headers.Authorization).toBeUndefined();

      const withEnv = new OpenAIProvider({ provider: "openai", model: "m", baseUrl: "http://gw/v1", apiKeyEnv: "MY_KEY" });
      await withEnv.infer("p");
      expect(lastBody(mock, "gw/v1/chat").init.headers.Authorization).toBe("Bearer abc");
    });

    it("skips silently without a key on official API", async () => {
      const mock = vi.fn();
      global.fetch = mock as unknown as typeof fetch;
      expect(await new OpenAIProvider({ provider: "openai", model: "m" }).infer("p")).toBe("");
      expect(mock).not.toHaveBeenCalled();
    });

    describe("check()", () => {
      it("fails with friendly message when no key", async () => {
        await expect(new OpenAIProvider({ provider: "openai", model: "m" }).check()).rejects.toThrow(/OPENAI_API_KEY/);
      });

      it("maps 401", async () => {
        process.env["OPENAI_API_KEY"] = "bad";
        global.fetch = vi.fn().mockImplementation(() => jsonResponse({}, 401, "Unauthorized")) as unknown as typeof fetch;
        await expect(new OpenAIProvider({ provider: "openai", model: "m" }).check()).rejects.toThrow(/OpenAI rejected the API key/);
      });

      it("maps 404", async () => {
        global.fetch = vi.fn().mockImplementation(() => jsonResponse({}, 404, "Not Found")) as unknown as typeof fetch;
        await expect(
          new OpenAIProvider({ provider: "openai", model: "m", baseUrl: "http://x" }).check(),
        ).rejects.toThrow(/OpenAI-compatible/);
      });

      it("maps connection refused", async () => {
        global.fetch = vi.fn().mockRejectedValue(new Error("fetch failed: ECONNREFUSED")) as unknown as typeof fetch;
        await expect(
          new OpenAIProvider({ provider: "openai", model: "m", baseUrl: "http://localhost:1/v1" }).check(),
        ).rejects.toThrow(/Make sure it is running/);
      });

      it("reports missing model and passes when present", async () => {
        global.fetch = vi.fn().mockImplementation(() => jsonResponse({ data: [{ id: "a" }, { id: "b" }] })) as unknown as typeof fetch;
        await expect(new OpenAIProvider({ provider: "openai", model: "zzz", baseUrl: "http://x" }).check()).rejects.toThrow(/not available.*a, b/);
        await expect(new OpenAIProvider({ provider: "openai", model: "b", baseUrl: "http://x" }).check()).resolves.toBeUndefined();
      });
    });
  });

  describe("AnthropicProvider", () => {
    it("sends Messages API request shape", async () => {
      process.env["ANTHROPIC_API_KEY"] = "ak";
      const mock = vi.fn().mockImplementation(() =>
        jsonResponse({ content: [{ type: "text", text: "claude says" }], usage: { input_tokens: 4, output_tokens: 6 } }),
      );
      global.fetch = mock as unknown as typeof fetch;

      const p = new AnthropicProvider({ provider: "anthropic", model: "" });
      const out = await p.infer("q", { system: "sys", maxTokens: 50 });

      expect(out).toBe("claude says");
      const { url, init, body } = lastBody(mock, "/v1/messages");
      expect(url).toBe("https://api.anthropic.com/v1/messages");
      expect(init.headers["x-api-key"]).toBe("ak");
      expect(init.headers["anthropic-version"]).toBe("2023-06-01");
      expect(body.model).toBe("claude-sonnet-5-5");
      expect(body.system).toBe("sys");
      expect(body.max_tokens).toBe(50);
      expect(body.messages).toEqual([{ role: "user", content: "q" }]);
      expect(p.getTokenUsage()).toMatchObject({ inputTokens: 4, outputTokens: 6, callCount: 1 });
    });

    it("omits system when not provided", async () => {
      process.env["ANTHROPIC_API_KEY"] = "ak";
      const mock = vi.fn().mockImplementation(() => jsonResponse({ content: [{ text: "x" }] }));
      global.fetch = mock as unknown as typeof fetch;
      await new AnthropicProvider({ provider: "anthropic", model: "m" }).infer("q");
      expect(lastBody(mock, "/v1/messages").body.system).toBeUndefined();
    });

    it("check() maps missing key and 401", async () => {
      await expect(new AnthropicProvider({ provider: "anthropic", model: "m" }).check()).rejects.toThrow(/ANTHROPIC_API_KEY/);
      process.env["ANTHROPIC_API_KEY"] = "bad";
      global.fetch = vi.fn().mockImplementation(() => jsonResponse({ error: "x" }, 401, "Unauthorized")) as unknown as typeof fetch;
      await expect(new AnthropicProvider({ provider: "anthropic", model: "m" }).check()).rejects.toThrow(/key was rejected/);
    });

    it("check() passes on success", async () => {
      process.env["ANTHROPIC_API_KEY"] = "ak";
      global.fetch = vi.fn().mockImplementation(() => jsonResponse({ content: [{ text: "pong" }] })) as unknown as typeof fetch;
      await expect(new AnthropicProvider({ provider: "anthropic", model: "m" }).check()).resolves.toBeUndefined();
    });
  });

  describe("OllamaProvider", () => {
    it("sends system prompt and maxTokens override", async () => {
      const mock = vi.fn().mockImplementation((url: string) => {
        if (String(url).includes("/api/tags")) return jsonResponse({ models: [{ name: "m:latest" }] });
        return jsonResponse({ choices: [{ message: { content: "ok" } }] });
      });
      global.fetch = mock as unknown as typeof fetch;

      const p = new OllamaProvider({ provider: "ollama", model: "m" });
      expect(await p.infer("hi", { system: "S", maxTokens: 12 })).toBe("ok");
      const { body } = lastBody(mock, "/v1/chat/completions");
      expect(body.messages[0]).toEqual({ role: "system", content: "S" });
      expect(body.max_tokens).toBe(12);

      // Health check runs only once
      await p.infer("again");
      expect(mock.mock.calls.filter((c) => String(c[0]).includes("/api/tags"))).toHaveLength(1);
    });

    it("check() reports Ollama not running", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("fetch failed")) as unknown as typeof fetch;
      await expect(new OllamaProvider({ provider: "ollama", model: "m" }).check()).rejects.toThrow(/ollama serve/);
    });
  });

  describe("mapBedrockError", () => {
    it("maps credential, access, not-found and network errors", () => {
      const named = (name: string, msg: string) => Object.assign(new Error(msg), { name });
      expect(mapBedrockError(named("CredentialsProviderError", "Could not load credentials from any providers"), "m", "us-east-1")).toMatch(/credentials are missing or expired/);
      expect(mapBedrockError(named("ExpiredTokenException", "The security token included in the request is expired"), "m", "us-east-1")).toMatch(/expired/);
      expect(mapBedrockError(named("AccessDeniedException", "You don't have access to the model"), "m", "us-west-2")).toMatch(/Model access/);
      expect(mapBedrockError(named("ResourceNotFoundException", "Model not found"), "m", "eu-west-1")).toMatch(/not found in eu-west-1/);
      expect(mapBedrockError(new Error("getaddrinfo ENOTFOUND bedrock-runtime.xx.amazonaws.com"), "m", "xx")).toMatch(/Cannot reach AWS Bedrock/);
    });
  });
});
