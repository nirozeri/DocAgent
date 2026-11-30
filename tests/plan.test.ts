import { describe, it, expect } from "vitest";
import { createFixPlan, parsePlan, planPrompt, rulesPlan } from "../src/app/plan.js";
import type { Assessment } from "../src/app/assess.js";

const review = {
  project: "shop", repoPath: "/x", remote: false, analyzedAt: "", score: 30, grade: "poor",
  areas: { code: { score: 10, label: "", summary: "" }, project: { score: 40, label: "", summary: "" }, ai: { score: 0, label: "", summary: "" }, freshness: { score: 40, label: "", summary: "" } },
  code: { files: 10, symbols: 40, documented: 4, publicSymbols: 30, publicDocumented: 3, brief: 1, paramsUndocumented: 2, byLanguage: [], weakestFolders: [{ folder: "src/cart", documented: 0, total: 9 }] },
  docs: { readme: { file: "README.md", words: 50, sections: ["Shop"], hasUsage: false, hasOverview: false }, aiFiles: [], llmsTxt: false, other: [] },
  freshness: { isGit: true, automatic: false }, aiRequests: 60,
  context: { techStack: ["TypeScript"], entryPoints: ["src/index.ts"], folders: [{ folder: "src/cart", files: 4 }], undocumented: [{ folder: "src/cart", names: ["addItem"] }] },
  findings: [{ id: "comments-low", area: "code", severity: "critical", title: "Only 10%", detail: "d" }],
  plan: [
    { id: "map", who: "docagent", title: "Explain everything", detail: "map detail", apply: { outputs: ["assistant", "website"] }, fixes: [] },
    { id: "comments", who: "docagent", title: "Add comments", detail: "comments detail", apply: { comments: "branch" }, fixes: [] },
    { id: "auto", who: "docagent", title: "Keep up to date", detail: "auto detail", apply: { keep: "commit" }, fixes: [] },
    { id: "readme", who: "you", title: "Write a README", detail: "readme detail", fixes: [] },
  ],
} as unknown as Assessment;

describe("plan to fix the docs", () => {
  it("keeps DocAgent's fixed steps and their settings, and takes the AI's reasons, order and manual steps", () => {
    const raw = "Here you go:\n```json\n" + JSON.stringify({
      summary: "Docs are thin; src/cart has none.",
      steps: [
        { id: "comments", who: "docagent", why: "src/cart has 0 of 9.", actions: ["Start with addItem"], priority: "now", title: "IGNORED" },
        { id: "invented", who: "docagent", title: "Rewrite the code", why: "no" },
        { id: "x", who: "you", title: "Add a Getting started section", why: "No install steps.", actions: ["List npm install"], priority: "next", effort: "20 minutes" },
        { id: "map", who: "docagent", priority: "later" },
      ],
    }) + "\n```";
    const p = parsePlan(raw, review)!;
    expect(p.summary).toContain("src/cart");
    expect(p.steps.map((s) => s.id)).toEqual(["comments", "you-1", "auto", "map"]);
    const comments = p.steps[0]!;
    expect(comments).toMatchObject({ title: "Add comments", apply: { comments: "branch" }, why: "src/cart has 0 of 9.", actions: ["Start with addItem"] });
    expect(p.steps.find((s) => s.id === "auto")).toMatchObject({ priority: "next", why: "auto detail" }); // left out by the AI → kept
    expect(p.steps.find((s) => s.id === "map")!.why).toBe("map detail");
    expect(p.steps.some((s) => s.title.includes("Rewrite"))).toBe(false);
  });

  it("caps the AI's manual steps and actions", () => {
    const steps = Array.from({ length: 9 }, (_, i) => ({ who: "you", title: `t${i}`, actions: ["a", "b", "c", "d", "e", "f"] }));
    const p = parsePlan(JSON.stringify({ steps }), review)!;
    const you = p.steps.filter((s) => s.who === "you");
    expect(you).toHaveLength(5);
    expect(you[0]!.actions).toHaveLength(4);
  });

  it("rejects answers it can't use", () => {
    expect(parsePlan("no json here", review)).toBeNull();
    expect(parsePlan("{ broken", review)).toBeNull();
    expect(parsePlan('{"summary":"x"}', review)).toBeNull();
  });

  it("falls back to the standard plan without an AI", async () => {
    const p = await createFixPlan(review, { provider: "none", model: "" });
    expect(p.source).toBe("rules");
    expect(p.note).toMatch(/No AI was chosen/);
    expect(p.steps.filter((s) => s.who === "docagent").every((s) => s.priority === "now")).toBe(true);
    expect(rulesPlan(review).steps).toHaveLength(4);
  });

  it("gives the AI only the review's facts and the fixed step ids", () => {
    const prompt = planPrompt(review);
    for (const id of ['"map"', '"comments"', '"auto"']) expect(prompt).toContain(`id ${id}`);
    expect(prompt).toContain("src/cart: addItem");
    expect(prompt).toContain("README: README.md, 50 words");
  });
});
