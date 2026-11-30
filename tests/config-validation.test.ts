import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config/index.js";
import type { CliOptions } from "../src/models/index.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";

describe("LLM Config Validation", () => {
  let tempDir: string;

  function createTempRepo(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-test-"));
    return dir;
  }

  function makeCliOptions(overrides?: Partial<CliOptions>): CliOptions {
    if (!tempDir) tempDir = createTempRepo();
    return {
      repoPath: tempDir,
      ...overrides,
    };
  }

  function writeConfig(dir: string, config: Record<string, unknown>): void {
    const yaml = Object.entries(config)
      .map(([k, v]) => {
        if (typeof v === "object" && v !== null) {
          const inner = Object.entries(v as Record<string, unknown>)
            .map(([ik, iv]) => `  ${ik}: ${iv}`)
            .join("\n");
          return `${k}:\n${inner}`;
        }
        return `${k}: ${v}`;
      })
      .join("\n");
    fs.writeFileSync(path.join(dir, ".docagent.yml"), yaml);
  }

  it("accepts valid maxTokens values", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", maxTokens: 1000, temperature: 0.5 } });
    const config = await loadConfig(makeCliOptions());
    expect(config.llm?.maxTokens).toBe(1000);
  });

  it("accepts maxTokens at boundaries (1 and 8192)", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", maxTokens: 1 } });
    const config = await loadConfig(makeCliOptions());
    expect(config.llm?.maxTokens).toBe(1);

    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", maxTokens: 8192 } });
    const config2 = await loadConfig(makeCliOptions());
    expect(config2.llm?.maxTokens).toBe(8192);
  });

  it("rejects maxTokens = 0", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", maxTokens: 0 } });
    await expect(loadConfig(makeCliOptions())).rejects.toThrow("maxTokens must be an integer between 1 and 8192");
  });

  it("rejects maxTokens > 8192", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", maxTokens: 9000 } });
    await expect(loadConfig(makeCliOptions())).rejects.toThrow("maxTokens must be an integer between 1 and 8192");
  });

  it("rejects negative maxTokens", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", maxTokens: -1 } });
    await expect(loadConfig(makeCliOptions())).rejects.toThrow("maxTokens must be an integer between 1 and 8192");
  });

  it("accepts valid temperature values", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", temperature: 0.7 } });
    const config = await loadConfig(makeCliOptions());
    expect(config.llm?.temperature).toBe(0.7);
  });

  it("accepts temperature at boundaries (0.0 and 1.0)", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", temperature: 0 } });
    const config = await loadConfig(makeCliOptions());
    expect(config.llm?.temperature).toBe(0);

    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", temperature: 1.0 } });
    const config2 = await loadConfig(makeCliOptions());
    expect(config2.llm?.temperature).toBe(1.0);
  });

  it("rejects temperature > 1.0", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", temperature: 1.1 } });
    await expect(loadConfig(makeCliOptions())).rejects.toThrow("temperature must be a number between 0.0 and 1.0");
  });

  it("rejects negative temperature", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test", temperature: -0.1 } });
    await expect(loadConfig(makeCliOptions())).rejects.toThrow("temperature must be a number between 0.0 and 1.0");
  });

  it("uses defaults when maxTokens and temperature not specified", async () => {
    tempDir = createTempRepo();
    writeConfig(tempDir, { llm: { provider: "bedrock", model: "test" } });
    const config = await loadConfig(makeCliOptions());
    expect(config.llm?.maxTokens).toBeUndefined();
    expect(config.llm?.temperature).toBeUndefined();
  });
});
