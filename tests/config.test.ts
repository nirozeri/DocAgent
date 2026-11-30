import os from "node:os";
import { describe, it, expect } from "vitest";
import { loadConfig } from "../src/config/index.js";
import path from "node:path";

describe("Config Loader", () => {
  const testRepoPath = path.resolve(".");

  describe("loadConfig", () => {
    it("returns defaults when no config file exists", async () => {
      const config = await loadConfig({ repoPath: testRepoPath });
      expect(config.repoPath).toBe(testRepoPath);
      expect(config.outputDir).toBe(path.join(os.homedir(), "DocAgent"));
      expect(config.formats).toEqual(["knowledge", "llms-txt", "agents-md", "markdown", "html"]);
      expect(config.ci).toBe(false);
    });

    it("CLI options override defaults", async () => {
      const config = await loadConfig({
        repoPath: testRepoPath,
        outputDir: "./custom-output",
        formats: ["html"],
        ci: true,
      });
      expect(config.outputDir).toBe(path.resolve("./custom-output"));
      expect(config.formats).toEqual(["html"]);
      expect(config.ci).toBe(true);
    });

    it("expands format aliases and adds markdown for llms.txt links", async () => {
      const config = await loadConfig({ repoPath: testRepoPath, formats: ["ai"] as never });
      expect(config.formats).toEqual(["knowledge", "llms-txt", "agents-md", "markdown"]);
    });

    it("rejects unknown formats", async () => {
      await expect(loadConfig({ repoPath: testRepoPath, formats: ["pdf"] as never })).rejects.toThrow("Invalid output format");
    });

    it("throws if repoPath does not exist", async () => {
      await expect(
        loadConfig({ repoPath: "/nonexistent/path" }),
      ).rejects.toThrow("Repository path does not exist");
    });

    it("throws if repoPath is a file", async () => {
      await expect(
        loadConfig({ repoPath: path.resolve("package.json") }),
      ).rejects.toThrow("Repository path is not a directory");
    });

    it("throws if formats is empty", async () => {
      await expect(
        loadConfig({ repoPath: testRepoPath, formats: [] }),
      ).rejects.toThrow("At least one output format required");
    });
  });
});
