import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { codexArgs, codexPrompt, codexSetup, findCodex, mapCodexError, parseCodexEvents } from "../src/llm/codex.js";
import { createLLMProvider } from "../src/llm/index.js";
import { aiLabel, findAiApps } from "../src/app/ai.js";

const events = (...lines: unknown[]) => lines.map((l) => JSON.stringify(l)).join("\n");

describe("codex provider", () => {
  it("runs read-only, without saving a session, and passes a chosen model", () => {
    expect(codexArgs("default")).toEqual(["exec", "--sandbox", "read-only", "--skip-git-repo-check", "--ephemeral", "--json", "--color", "never", "-"]);
    expect(codexArgs("gpt-5.4")).toContain("-m");
    expect(codexArgs("openai.gpt-5.4").slice(-3)).toEqual(["-m", "openai.gpt-5.4", "-"]);
  });

  it("refuses a model name that would be read as a flag", () => {
    expect(() => codexArgs("--dangerously-bypass-approvals-and-sandbox")).toThrow(/isn't a valid Codex model/);
    expect(() => codexArgs("gpt 5; rm -rf /")).toThrow();
  });

  it("takes the last agent message and the token use from the JSON events", () => {
    const out = events(
      { type: "thread.started", thread_id: "t" },
      { type: "item.completed", item: { type: "error", message: "Codex is ignoring 2 unrecognized configuration settings." } },
      { type: "item.completed", item: { type: "agent_message", text: "first" } },
      { type: "item.completed", item: { type: "agent_message", text: "The answer." } },
      { type: "turn.completed", usage: { input_tokens: 100, output_tokens: 7 } },
    );
    expect(parseCodexEvents(out + "\nnot json")).toEqual({ text: "The answer.", inputTokens: 100, outputTokens: 7 });
  });

  it("reports a failed turn", () => {
    expect(() => parseCodexEvents(events({ type: "turn.failed", error: { message: "401 Unauthorized" } }))).toThrow("401 Unauthorized");
  });

  it("tells Codex to answer instead of working on files, keeping the instructions", () => {
    const p = codexPrompt("Summarize foo()", "You write docs.");
    expect(p).toMatch(/Do not run commands/);
    expect(p).toContain("<instructions>\nYou write docs.\n</instructions>");
    expect(p).toContain("<request>\nSummarize foo()\n</request>");
  });

  it("explains the usual errors in plain words", () => {
    expect(mapCodexError(new Error("spawn codex ENOENT"))).toMatch(/isn't installed/);
    expect(mapCodexError(new Error("401 Unauthorized"))).toMatch(/codex login/);
  });

  it("finds codex in the usual folders and reads its model", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "codex-home-"));
    const bin = path.join(home, ".toolbox", "bin");
    fs.mkdirSync(bin, { recursive: true });
    expect(findCodex({ home, pathDirs: [bin] })).toBeNull();
    fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\n", { mode: 0o755 });
    expect(findCodex({ home, pathDirs: [bin] })).toBe(path.join(bin, "codex"));

    fs.mkdirSync(path.join(home, ".codex"));
    fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model_provider = "amazon-bedrock"\nmodel = "openai.gpt-5.4"\n\n[profiles.x]\nmodel = "other"\n');
    const before = process.env["CODEX_HOME"];
    delete process.env["CODEX_HOME"];
    expect(codexSetup(home)).toEqual({ model: "openai.gpt-5.4", provider: "amazon-bedrock" });
    if (before !== undefined) process.env["CODEX_HOME"] = before;

    const apps = findAiApps({ home, pathDirs: [bin], apps: path.join(home, "Applications") });
    expect(apps.find((a) => a.name === "Codex")?.note).toMatch(/Codex on this computer/);
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("is a provider like the others", () => {
    expect(createLLMProvider({ provider: "codex", model: "" }).name).toBe("codex");
    expect(aiLabel({ provider: "codex", model: "gpt-5.4" })).toBe("gpt-5.4 via Codex");
  });
});
