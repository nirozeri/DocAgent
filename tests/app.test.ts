import { describe, it, expect, afterEach, beforeEach } from "vitest";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProgressTracker, humanDuration, clockDuration } from "../src/app/progress.js";
import { pickNewestClaude, friendlyModelName, aiLabel, ollamaModels, paramBillions, pickDefaultAi, type AiOption } from "../src/app/ai.js";
import { estimateSeconds, formatsFor, choicesFor, normalizeSource, toInlineDocsMode } from "../src/app/session.js";
import { ClaudeCompat } from "../src/llm/index.js";
import { DocumentationEngine } from "../src/engine.js";
import { loadConfig } from "../src/config/index.js";
import { createEvent } from "../src/reporters/index.js";
import { MockLLMProvider } from "./helpers/mock-llm.js";
import type { ProgressEvent } from "../src/models/index.js";

const FIXTURE_REPO = path.join(import.meta.dirname, "fixtures", "sample-repo");

describe("ProgressTracker", () => {
  const counts = { read: 3, functions: 10, classes: 0, files: 3, folders: 2, overview: 1 };

  it("knows every step's size from the start and counts finished items", () => {
    const t = new ProgressTracker();
    t.onEvent(createEvent("run:start", { aiRequests: 16, usesAi: true, counts }));
    t.onEvent(createEvent("pass:start", { pass: 1, total: 10 }));
    for (let i = 0; i < 4; i++) t.onEvent(createEvent("item:done", { pass: 1 }));
    t.onEvent(createEvent("llm:call", { file: "src/a.ts", method: "run", level: "function" }));
    t.onEvent(createEvent("llm:response", {}));

    const s = t.snapshot();
    expect(s.steps.find((x) => x.id === "read")).toMatchObject({ status: "done", done: 3, total: 3 });
    expect(s.steps.find((x) => x.id === "functions")).toMatchObject({ status: "active", done: 4, total: 10, label: "Explaining each function" });
    expect(s.steps.find((x) => x.id === "folders")).toMatchObject({ status: "waiting", total: 2 });
    expect(s.current).toBe("src/a.ts › run");
    expect(s.answers).toEqual({ done: 1, total: 16 });
  });

  it("says 'Mapping' instead of 'Explaining' when no AI is used", () => {
    const t = new ProgressTracker();
    t.onEvent(createEvent("run:start", { aiRequests: 0, usesAi: false, counts }));
    expect(t.snapshot().steps.find((x) => x.id === "functions")!.label).toBe("Mapping each function");
  });

  it("marks earlier steps done when a later one starts, and ends in the right state", () => {
    const t = new ProgressTracker();
    t.onEvent(createEvent("run:start", { counts }));
    t.onEvent(createEvent("pass:start", { pass: 4, total: 2 }));
    expect(t.snapshot().steps.filter((s) => s.status === "done").map((s) => s.id)).toEqual(["read", "functions", "classes", "files"]);
    t.onEvent(createEvent("run:paused"));
    expect(t.snapshot().status).toBe("paused");
    t.onEvent(createEvent("run:error", { error: "boom" }));
    expect(t.snapshot()).toMatchObject({ status: "failed", error: "boom" });
  });

  it("turns AI hiccups into plain notices and counts skipped items", () => {
    const t = new ProgressTracker();
    const seen: string[] = [];
    t.subscribe((s) => { if (s.notice) seen.push(s.notice); });
    t.onEvent(createEvent("llm:retry", { error: "429" }));
    t.onEvent(createEvent("llm:failure", { error: "500" }));
    expect(seen[0]).toMatch(/busy/);
    expect(t.snapshot().skipped).toBe(1);
  });
});

describe("plain-language durations", () => {
  it("rounds estimates and formats elapsed time", () => {
    expect(humanDuration(20)).toBe("under a minute");
    expect(humanDuration(60 * 12 + 10)).toBe("about 12 minutes");
    expect(humanDuration(60 * 70)).toBe("about 1 hour 10 minutes");
    expect(clockDuration(45)).toBe("45s");
    expect(clockDuration(125)).toBe("2m 5s");
  });
});

describe("model choices", () => {
  const ids = [
    "us.anthropic.claude-3-haiku-20240307-v1:0",
    "us.anthropic.claude-sonnet-4-20250514-v1:0",
    "global.anthropic.claude-sonnet-4-5-20250929-v1:0",
    "us.anthropic.claude-sonnet-5-5",
    "global.anthropic.claude-sonnet-5-5",
    "us.anthropic.claude-haiku-5-5",
    "global.anthropic.claude-opus-4-8",
    "global.anthropic.claude-opus-5",
    "us.anthropic.claude-fable-5-1",
    "meta.llama3-70b-instruct-v1:0",
  ];

  it("offers the newest Claude of each family, Sonnet first and recommended, global profiles preferred", () => {
    const models = pickNewestClaude(ids);
    expect(models.map((m) => m.id)).toEqual(["global.anthropic.claude-sonnet-5-5", "us.anthropic.claude-haiku-5-5", "global.anthropic.claude-opus-5"]);
    expect(models.map((m) => m.title)).toEqual(["Claude Sonnet 5.5", "Claude Haiku 5.5", "Claude Opus 5"]);
    expect(models[0]!.recommended).toBe(true);
  });

  it("names models the way people say them", () => {
    expect(friendlyModelName("global.anthropic.claude-sonnet-4-5-20250929-v1:0")).toBe("Claude Sonnet 4.5");
    expect(friendlyModelName("claude-haiku-5-5")).toBe("Claude Haiku 5.5");
    expect(aiLabel({ provider: "bedrock", model: "global.anthropic.claude-sonnet-5-5" })).toBe("Claude Sonnet 5.5 via AWS");
    expect(aiLabel({ provider: "ollama", model: "qwen2.5-coder:7b" })).toBe("qwen2.5-coder:7b on this computer");
    expect(aiLabel(undefined)).toMatch(/^No AI/);
  });

  it("recommends a code model of a sensible size for local AI", () => {
    const models = ollamaModels([
      { name: "llama3:70b", size: 40e9 },
      { name: "qwen2.5-coder:1.5b", size: 1e9 },
      { name: "qwen2.5-coder:7b", size: 4.7e9 },
    ]);
    expect(models.find((m) => m.recommended)!.id).toBe("qwen2.5-coder:7b");
    expect(models.find((m) => m.id === "qwen2.5-coder:1.5b")!.subtitle).toMatch(/simpler/);
    expect(paramBillions("qwen2.5-coder:1.5b")).toBe(1.5);
  });
});

describe("default AI choice", () => {
  const opt = (id: string, provider: AiOption["provider"], section: AiOption["section"], extra: Partial<AiOption> = {}): AiOption =>
    ({ id, provider, section, title: id, subtitle: "", status: section === "available" ? "ready" : "setup", statusText: "", ...extra });
  const options = [
    opt("ollama", "ollama", "available"),
    opt("local:1234", "openai", "available", { preset: { baseUrl: "http://127.0.0.1:1234/v1" } }),
    opt("none", "none", "available"),
    opt("anthropic", "anthropic", "other"),
    opt("custom", "openai", "other"),
  ];

  it("reuses last time's choice, matching local servers by address", () => {
    expect(pickDefaultAi(options, { provider: "openai", baseUrl: "http://127.0.0.1:1234/v1" })).toBe("local:1234");
    expect(pickDefaultAi(options, { provider: "ollama" })).toBe("ollama");
  });

  it("falls back to the first ready AI when last time's isn't set up", () => {
    expect(pickDefaultAi(options, { provider: "anthropic" })).toBe("ollama");
    expect(pickDefaultAi(options)).toBe("ollama");
  });

  it("chooses No AI when nothing else is ready", () => {
    expect(pickDefaultAi(options.filter((o) => o.provider !== "ollama" && o.id !== "local:1234"))).toBe("none");
  });

  it("calls OpenAI-compatible servers on this computer local", () => {
    expect(aiLabel({ provider: "openai", model: "qwen3", baseUrl: "http://127.0.0.1:1234/v1" })).toBe("qwen3 on this computer");
    expect(aiLabel({ provider: "openai", model: "x", baseUrl: "https://gw.example.com/v1" })).toBe("x at https://gw.example.com/v1");
  });
});

describe("ClaudeCompat", () => {
  const req = { prompt: "hi", maxTokens: 100, temperature: 0.3 };
  const ok = (text: string, stop = "end_turn") => ({ content: [{ type: "text", text }], stop_reason: stop, usage: { input_tokens: 1, output_tokens: 1 } });

  it("drops temperature once a model refuses it, and remembers", async () => {
    const compat = new ClaudeCompat();
    const bodies: Array<Record<string, unknown>> = [];
    const send = async (body: Record<string, unknown>) => {
      bodies.push(body);
      if ("temperature" in body) throw new Error("`temperature` is deprecated for this model.");
      return ok("answer");
    };
    expect((await compat.run(req, send)).text).toBe("answer");
    expect((await compat.run(req, send)).text).toBe("answer");
    expect(bodies.map((b) => "temperature" in b)).toEqual([true, false, false]);
  });

  it("stops asking for no-thinking when a model rejects that form", async () => {
    const compat = new ClaudeCompat();
    const send = async (body: Record<string, unknown>) => {
      if (body["thinking"]) throw new Error('To turn thinking off on this model, send "thinking": {"type": "between_tools"} instead');
      return ok("fine");
    };
    expect((await compat.run(req, send)).text).toBe("fine");
  });

  it("gives the model more room when it ran out before answering", async () => {
    const compat = new ClaudeCompat();
    const limits: unknown[] = [];
    const send = async (body: Record<string, unknown>) => {
      limits.push(body["max_tokens"]);
      return limits.length === 1 ? { content: [{ type: "thinking", thinking: "" }], stop_reason: "max_tokens" } : ok("done");
    };
    expect((await compat.run(req, send)).text).toBe("done");
    expect(limits).toEqual([100, 400]);
  });

  it("joins every text block and ignores thinking blocks", async () => {
    const compat = new ClaudeCompat();
    const res = await compat.run(req, async () => ({ content: [{ type: "thinking" }, { type: "text", text: "a" }, { type: "text", text: "b" }] }));
    expect(res.text).toBe("ab");
  });

  it("judges parallel refusals by what each request sent", async () => {
    const compat = new ClaudeCompat();
    let calls = 0;
    const send = async (body: Record<string, unknown>) => {
      calls++;
      await new Promise((r) => setTimeout(r, 5));
      if ("temperature" in body) throw new Error("`temperature` is deprecated for this model.");
      return ok("x");
    };
    const results = await Promise.all([compat.run(req, send), compat.run(req, send), compat.run(req, send)]);
    expect(results.every((r) => r.text === "x")).toBe(true);
    expect(calls).toBe(6);
  });
});

describe("run setup", () => {
  it("estimates time from measured speed, model size, or cloud defaults", () => {
    expect(estimateSeconds(100, { provider: "bedrock", model: "m" }, 5, { "bedrock:m": 2 })).toBe(200);
    expect(estimateSeconds(100, { provider: "ollama", model: "qwen2.5-coder:7b" }, 5, {})).toBe(1010);
    expect(estimateSeconds(100, { provider: "anthropic", model: "x" }, 5, {})).toBe(180);
    expect(estimateSeconds(0, { provider: "anthropic", model: "x" }, 5, {})).toBe(0);
  });

  it("maps the plain output choices to formats and back", () => {
    const formats = formatsFor(["assistant", "website"]);
    expect(formats).toEqual(["knowledge", "llms-txt", "agents-md", "html"]);
    expect(choicesFor(formats)).toEqual(["assistant", "website"]);
    expect(choicesFor(undefined)).toEqual(["assistant", "website"]);
  });

  it("reads the code-comments choice, including settings saved by older versions", () => {
    expect(toInlineDocsMode(true)).toBe("branch");
    expect(toInlineDocsMode("direct")).toBe("direct");
    expect(toInlineDocsMode(false)).toBe("off");
    expect(toInlineDocsMode(undefined)).toBe("off");
    expect(toInlineDocsMode("nonsense")).toBe("off");
  });

  it("accepts sources the way people paste them", () => {
    expect(normalizeSource("github.com/org/repo")).toBe("https://github.com/org/repo");
    expect(normalizeSource("  '/tmp/my project'  ")).toBe("/tmp/my project");
    expect(normalizeSource("~/code")).toBe(path.join(process.env["HOME"] ?? "", "code"));
  });
});

describe("pausing a run", () => {
  let tmpOutput: string;
  let tmpRepo: string;

  beforeEach(async () => {
    tmpOutput = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-pause-out-"));
    tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-pause-repo-"));
    await fsp.cp(FIXTURE_REPO, tmpRepo, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tmpOutput, { recursive: true, force: true });
    await fsp.rm(tmpRepo, { recursive: true, force: true });
  });

  it("stops before the next AI request, saves finished work, and the next run reuses it", async () => {
    const config = await loadConfig({ repoPath: tmpRepo, outputDir: tmpOutput });
    config.llm = undefined;
    const events: ProgressEvent[] = [];
    let engine: DocumentationEngine;
    const llm = new MockLLMProvider();
    const infer = llm.infer.bind(llm);
    let calls = 0;
    llm.infer = async (p, o) => { if (++calls === 2) engine.pause(); return infer(p, o); };
    engine = new DocumentationEngine(config, { llm, reporters: [{ name: "t", onEvent: (e) => events.push(e), finalize: async () => {} }] });

    const result = await engine.execute();
    expect(result.status).toBe("paused");
    expect(result.errors).toEqual([]);
    expect(events.some((e) => e.type === "run:paused")).toBe(true);
    expect(events.filter((e) => e.type === "item:done").length).toBeGreaterThan(0);

    const graph = JSON.parse(await fsp.readFile(path.join(tmpOutput, "knowledge.json"), "utf-8")) as { nodes: Record<string, { doc: { generatedBy: string } }> };
    expect(Object.values(graph.nodes).filter((n) => n.doc.generatedBy === "llm").length).toBe(2);

    const plan = await new DocumentationEngine(config, { llm: new MockLLMProvider() }).prepare();
    expect(plan.reusedFromPreviousRun).toBe(2);
  });
});
