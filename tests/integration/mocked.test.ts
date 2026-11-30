import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DocumentationEngine } from "../../src/engine.js";
import { loadConfig } from "../../src/config/index.js";
import { MockLLMProvider } from "../helpers/mock-llm.js";
import type { KnowledgeGraph, ResolvedConfig } from "../../src/models/index.js";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const FIXTURE_REPO = path.join(import.meta.dirname, "..", "fixtures", "sample-repo");

describe("Integration: full pipeline with a mocked AI", () => {
  let tmpOutput: string;
  let tmpRepo: string;

  beforeEach(async () => {
    tmpOutput = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-int-out-"));
    tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-int-repo-"));
    await fsp.cp(FIXTURE_REPO, tmpRepo, { recursive: true });
  });

  afterEach(async () => {
    await fsp.rm(tmpOutput, { recursive: true, force: true });
    await fsp.rm(tmpRepo, { recursive: true, force: true });
  });

  it("completes and documents every fixture file", async () => {
    const result = await new DocumentationEngine(await buildConfig(tmpRepo, tmpOutput), { llm: new MockLLMProvider() }).execute();
    expect(result.status).toBe("completed");
    expect(result.files.total).toBe(3);
  });

  it("writes every output format", async () => {
    await new DocumentationEngine(await buildConfig(tmpRepo, tmpOutput), { llm: new MockLLMProvider() }).execute();
    for (const f of ["knowledge.json", "knowledge.schema.json", "llms.txt", "llms-full.txt", "AGENTS.md", "mkdocs.yml", "markdown/index.md", "html/index.html"]) {
      await expect(fsp.access(path.join(tmpOutput, f)), f).resolves.toBeUndefined();
    }
  });

  it("builds a bottom-up graph where each level is documented from the one below", async () => {
    const llm = new MockLLMProvider();
    await new DocumentationEngine(await buildConfig(tmpRepo, tmpOutput), { llm }).execute();
    const graph = await readGraph(tmpOutput);

    const levels = new Set(Object.values(graph.nodes).map((n) => n.level));
    expect([...levels].sort()).toEqual(["class", "file", "function", "method", "module", "solution"]);

    const fn = graph.nodes["function:src/main.ts#createApp"]!;
    expect(fn.calls).toContain("method:src/main.ts#App.start");
    expect(fn.source).toMatchObject({ path: "src/main.ts" });

    // The file prompt must include its symbols' finished summaries, the module prompt the file's, …
    const prompts = llm.getCallLog().map((c) => c.prompt);
    const filePrompt = prompts.find((p) => p.startsWith("Document this source file") && p.includes("File: src/main.ts"))!;
    expect(filePrompt).toContain(graph.nodes["class:src/main.ts#App"]!.doc.summary);
    const modulePrompt = prompts.find((p) => p.startsWith("Document this module"))!;
    expect(modulePrompt).toContain(graph.nodes["file:src/main.ts"]!.doc.summary);
    const solutionPrompt = prompts.find((p) => p.startsWith("Document this entire software solution"))!;
    expect(solutionPrompt).toContain(graph.nodes["module:src"]!.doc.summary);
    expect(graph.nodes["solution"]!.doc.generatedBy).toBe("llm");
  });

  it("re-runs without AI requests when nothing changed, and only re-documents what changed", async () => {
    const config = await buildConfig(tmpRepo, tmpOutput);
    await new DocumentationEngine(config, { llm: new MockLLMProvider() }).execute();

    const second = new MockLLMProvider();
    await new DocumentationEngine(config, { llm: second }).execute();
    expect(second.getCallCount()).toBe(0);

    // Change one Python function: that function, its file, its module and the solution are redone.
    const py = path.join(tmpRepo, "src", "utils.py");
    await fsp.writeFile(py, (await fsp.readFile(py, "utf-8")) + "\n\ndef added_later(x):\n    return x * 2\n");
    const third = new MockLLMProvider();
    await new DocumentationEngine(config, { llm: third }).execute();
    const redone = third.getCallLog().map((c) => c.prompt.split("\n")[0] ?? "");
    expect(third.getCallCount()).toBeGreaterThanOrEqual(4);
    expect(third.getCallCount()).toBeLessThan(8);
    expect(redone.some((l) => l.includes("src/utils.py"))).toBe(true);
    expect(redone.some((l) => l.includes("src/main.ts"))).toBe(false);
  });

  it("works with no AI at all (structure + existing comments)", async () => {
    const result = await new DocumentationEngine(await buildConfig(tmpRepo, tmpOutput)).execute();
    expect(result.status).toBe("completed");
    const graph = await readGraph(tmpOutput);
    expect(graph.nodes["class:src/main.ts#App"]!.doc.generatedBy).toBe("existing-comment");
  });

  it("prepare() reports the plan before any AI request", async () => {
    const llm = new MockLLMProvider();
    const engine = new DocumentationEngine(await buildConfig(tmpRepo, tmpOutput), { llm });
    const plan = await engine.prepare();
    expect(plan.files).toBe(3);
    expect(plan.pendingAiRequests).toBeGreaterThan(0);
    expect(llm.getCallCount()).toBe(0);
  });
});

async function buildConfig(repoPath: string, outputDir: string): Promise<ResolvedConfig> {
  const config = await loadConfig({ repoPath, outputDir });
  config.llm = undefined; // ignore the fixture's .docagent.yml provider; tests inject a mock
  config.ci = true;
  config.quiet = true;
  return config;
}

async function readGraph(outputDir: string): Promise<KnowledgeGraph> {
  return JSON.parse(await fsp.readFile(path.join(outputDir, "knowledge.json"), "utf-8")) as KnowledgeGraph;
}
