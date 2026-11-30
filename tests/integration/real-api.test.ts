import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { DocumentationEngine } from "../../src/engine.js";
import { loadConfig } from "../../src/config/index.js";
import type { ResolvedConfig } from "../../src/models/index.js";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";

const FIXTURE_REPO = path.join(import.meta.dirname, "..", "fixtures", "sample-repo");
const SKIP = !process.env["TEST_REAL_API"];

// TEST_PROVIDER=ollama|anthropic|openai|bedrock (default bedrock), TEST_MODEL optional
const PROVIDER = process.env["TEST_PROVIDER"] ?? "bedrock";

describe.skipIf(SKIP)(`Integration: Real API (${PROVIDER})`, () => {
  let tmpOutput: string;
  let tmpRepo: string;

  beforeEach(async () => {
    tmpOutput = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-real-out-"));
    tmpRepo = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-real-repo-"));
    await copyDir(FIXTURE_REPO, tmpRepo);
  });

  afterEach(async () => {
    await fsp.rm(tmpOutput, { recursive: true, force: true });
    await fsp.rm(tmpRepo, { recursive: true, force: true });
  });

  it("full pipeline with real Bedrock completes", async () => {
    const config = await buildConfig(tmpRepo, tmpOutput);
    const engine = new DocumentationEngine(config);
    const result = await engine.execute();

    expect(["completed", "completed-with-errors"]).toContain(result.status);
  }, 300000); // real AI can be slow

  it("LLM generates non-empty summaries", async () => {
    const config = await buildConfig(tmpRepo, tmpOutput);
    const engine = new DocumentationEngine(config);
    await engine.execute();

    const graph = JSON.parse(await fsp.readFile(path.join(tmpOutput, "knowledge.json"), "utf-8"));
    const llmDocs = Object.values(graph.nodes as Record<string, { doc: { generatedBy: string; summary: string } }>)
      .filter((n) => n.doc.generatedBy === "llm");
    expect(llmDocs.length).toBeGreaterThan(0);
    expect(graph.nodes.solution.doc.generatedBy).toBe("llm");
  }, 300000);

  it("token usage is tracked", async () => {
    const config = await buildConfig(tmpRepo, tmpOutput);
    const engine = new DocumentationEngine(config);
    const result = await engine.execute();

    expect(result.tokenUsage).toBeDefined();
    expect(result.tokenUsage!.totalTokens).toBeGreaterThan(0);
    expect(result.tokenUsage!.callCount).toBeGreaterThan(0);
  }, 300000);
});

async function buildConfig(repoPath: string, outputDir: string): Promise<ResolvedConfig> {
  const config = await loadConfig({ repoPath });
  config.outputDir = outputDir;
  config.ci = true;
  config.quiet = true;
  config.fresh = true;
  config.llm = {
    provider: PROVIDER,
    model: process.env["TEST_MODEL"] ?? "",
    region: process.env["AWS_REGION"] || "us-east-1",
  };
  return config;
}

async function copyDir(src: string, dest: string): Promise<void> {
  const entries = await fsp.readdir(src, { withFileTypes: true });
  await fsp.mkdir(dest, { recursive: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      await copyDir(srcPath, destPath);
    } else {
      await fsp.copyFile(srcPath, destPath);
    }
  }
}
