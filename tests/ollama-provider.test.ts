import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createLLMProvider, OllamaProvider } from "../src/llm/index.js";

describe("OllamaProvider", () => {
  let originalFetch: typeof global.fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  describe("createLLMProvider", () => {
    it("creates OllamaProvider when provider is 'ollama'", () => {
      const provider = createLLMProvider({ provider: "ollama", model: "qwen2.5:14b" });
      expect(provider).toBeInstanceOf(OllamaProvider);
    });

    it("uses default model when none specified", () => {
      const provider = createLLMProvider({ provider: "ollama", model: "" });
      expect(provider).toBeInstanceOf(OllamaProvider);
    });
  });

  describe("health check", () => {
    it("throws helpful error when Ollama is not running", async () => {
      global.fetch = vi.fn().mockRejectedValue(new Error("fetch failed: ECONNREFUSED"));

      const provider = new OllamaProvider({ provider: "ollama", model: "qwen2.5:14b" });
      await expect(provider.infer("test")).rejects.toThrow("Ollama is not running");
      await expect(provider.infer("test")).rejects.toThrow("ollama serve");
    });

    it("throws helpful error when model is not pulled", async () => {
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.toString().includes("/api/tags")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ models: [{ name: "llama3:latest" }] }),
          });
        }
        return Promise.reject(new Error("unexpected call"));
      });

      const provider = new OllamaProvider({ provider: "ollama", model: "qwen2.5:14b" });
      await expect(provider.infer("test")).rejects.toThrow('Model "qwen2.5:14b" is not available locally');
      await expect(provider.infer("test")).rejects.toThrow("ollama pull qwen2.5:14b");
    });

    it("passes health check when model is available", async () => {
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.toString().includes("/api/tags")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ models: [{ name: "qwen2.5:14b" }] }),
          });
        }
        if (url.toString().includes("/v1/chat/completions")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              choices: [{ message: { content: "Test summary" } }],
              usage: { prompt_tokens: 10, completion_tokens: 5 },
            }),
          });
        }
        return Promise.reject(new Error(`unexpected URL: ${url}`));
      });

      const provider = new OllamaProvider({ provider: "ollama", model: "qwen2.5:14b" });
      const result = await provider.infer("Summarize this file");
      expect(result).toBe("Test summary");
    });
  });

  describe("inference", () => {
    function mockOllamaServer(responses: string[]) {
      let callIndex = 0;
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.toString().includes("/api/tags")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ models: [{ name: "qwen2.5:14b" }] }),
          });
        }
        if (url.toString().includes("/v1/chat/completions")) {
          const content = responses[callIndex] ?? "";
          callIndex++;
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              choices: [{ message: { content } }],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }),
          });
        }
        return Promise.reject(new Error(`unexpected URL: ${url}`));
      });
    }

    it("sends correct request format to Ollama", async () => {
      mockOllamaServer(["A documentation summary"]);
      const provider = new OllamaProvider({ provider: "ollama", model: "qwen2.5:14b" });
      await provider.infer("Summarize this code");

      const calls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls;
      const chatCall = calls.find((c) => c[0].toString().includes("/v1/chat/completions"));
      expect(chatCall).toBeDefined();

      const body = JSON.parse(chatCall![1].body);
      expect(body.model).toBe("qwen2.5:14b");
      expect(body.messages[0].role).toBe("user");
      expect(body.messages[0].content).toBe("Summarize this code");
      expect(body.max_tokens).toBe(1024);
      expect(body.temperature).toBe(0.3);
    });

    it("tracks token usage", async () => {
      mockOllamaServer(["response 1", "response 2"]);
      const provider = new OllamaProvider({ provider: "ollama", model: "qwen2.5:14b" });
      await provider.infer("prompt 1");
      await provider.infer("prompt 2");

      const usage = provider.getTokenUsage();
      expect(usage.inputTokens).toBe(40); // 20 * 2
      expect(usage.outputTokens).toBe(20); // 10 * 2
      expect(usage.totalTokens).toBe(60);
      expect(usage.callCount).toBe(2);
    });

    it("respects token budget", async () => {
      mockOllamaServer(["response"]);
      const provider = new OllamaProvider({
        provider: "ollama",
        model: "qwen2.5:14b",
        totalBudget: 30,
        maxTokens: 10, // the first call reserves ~13 (prompt estimate + maxTokens), so it fits
      });
      await provider.infer("first call"); // Uses 30 tokens (20+10), hitting budget

      const result = await provider.infer("second call"); // Should be skipped
      expect(result).toBe("");

      const usage = provider.getTokenUsage();
      expect(usage.callCount).toBe(1);
    });

    it("uses custom host from config", async () => {
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.toString().includes("http://myserver:9999/api/tags")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ models: [{ name: "qwen2.5:14b" }] }),
          });
        }
        if (url.toString().includes("http://myserver:9999/v1/chat/completions")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              choices: [{ message: { content: "remote response" } }],
              usage: { prompt_tokens: 5, completion_tokens: 3 },
            }),
          });
        }
        return Promise.reject(new Error(`unexpected URL: ${url}`));
      });

      const provider = new OllamaProvider({
        provider: "ollama",
        model: "qwen2.5:14b",
        host: "http://myserver:9999",
      });
      const result = await provider.infer("test");
      expect(result).toBe("remote response");
    });

    it("uses custom temperature and maxTokens", async () => {
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.toString().includes("/api/tags")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ models: [{ name: "qwen2.5:7b" }] }),
          });
        }
        if (url.toString().includes("/v1/chat/completions")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              choices: [{ message: { content: "response" } }],
              usage: { prompt_tokens: 20, completion_tokens: 10 },
            }),
          });
        }
        return Promise.reject(new Error(`unexpected URL: ${url}`));
      });

      const provider = new OllamaProvider({
        provider: "ollama",
        model: "qwen2.5:7b",
        maxTokens: 1000,
        temperature: 0.7,
      });
      await provider.infer("test prompt");

      const calls = (global.fetch as ReturnType<typeof vi.fn>).mock.calls;
      const chatCall = calls.find((c) => c[0].toString().includes("/v1/chat/completions"));
      const body = JSON.parse(chatCall![1].body);
      expect(body.max_tokens).toBe(1000);
      expect(body.temperature).toBe(0.7);
      expect(body.model).toBe("qwen2.5:7b");
    });
  });

  describe("circuit breaker", () => {
    it("triggers circuit breaker after consecutive failures", async () => {
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.toString().includes("/api/tags")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ models: [{ name: "qwen2.5:14b" }] }),
          });
        }
        if (url.toString().includes("/v1/chat/completions")) {
          // Use 400 (permanent error) so retry logic throws immediately without delay
          return Promise.resolve({
            ok: false,
            status: 400,
            statusText: "Bad Request",
            text: () => Promise.resolve("bad request"),
          });
        }
        return Promise.reject(new Error(`unexpected URL: ${url}`));
      });

      const provider = new OllamaProvider({
        provider: "ollama",
        model: "qwen2.5:14b",
        maxConsecutiveFailures: 3,
      });

      // Suppress console.error during test
      const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

      // First two failures return empty string
      const r1 = await provider.infer("prompt 1");
      expect(r1).toBe("");
      const r2 = await provider.infer("prompt 2");
      expect(r2).toBe("");

      // Third failure triggers circuit breaker
      await expect(provider.infer("prompt 3")).rejects.toThrow("Circuit breaker");

      consoleSpy.mockRestore();
    });
  });

  describe("model matching", () => {
    it("matches model with :latest suffix", async () => {
      global.fetch = vi.fn().mockImplementation((url: string) => {
        if (url.toString().includes("/api/tags")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ models: [{ name: "qwen2.5:latest" }] }),
          });
        }
        if (url.toString().includes("/v1/chat/completions")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({
              choices: [{ message: { content: "ok" } }],
              usage: { prompt_tokens: 1, completion_tokens: 1 },
            }),
          });
        }
        return Promise.reject(new Error(`unexpected URL: ${url}`));
      });

      const provider = new OllamaProvider({ provider: "ollama", model: "qwen2.5" });
      const result = await provider.infer("test");
      expect(result).toBe("ok");
    });
  });
});
