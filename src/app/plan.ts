import type { LLMConfig } from "../models/index.js";
import { createLLMProvider } from "../llm/index.js";
import { aiLabel, testConnection } from "./ai.js";
import { choicesFromPlan, type Assessment, type PlanStep } from "./assess.js";

/**
 * Turn a review into a plan. The steps DocAgent can do are fixed by the review
 * (they map to setup choices); the AI explains them for this project, orders and
 * prioritises them, adds concrete actions, and adds the manual steps a person
 * should take. It may only use the review's facts. Anything it returns that
 * doesn't fit is dropped, and without a usable AI the review's own plan is used.
 */

export type Priority = "now" | "next" | "later";

export interface PlannedStep extends PlanStep {
  priority: Priority;
  /** Why this matters for this project. */
  why: string;
  /** Concrete things to do or check. */
  actions: string[];
  effort?: string;
}

export interface FixPlan {
  source: "ai" | "rules";
  /** "Claude Sonnet 5.5 via AWS" when written by an AI. */
  plannedBy?: string;
  summary: string;
  steps: PlannedStep[];
  /** Why the AI plan isn't used (when source is "rules"). */
  note?: string;
}

const MAX_YOU_STEPS = 5;
const MAX_ACTIONS = 4;

export const PLAN_SYSTEM = `You are the documentation lead for a software project. You write short, specific improvement plans.
Rules:
- Use ONLY the facts given. Never invent files, folders, commands, tools or numbers.
- Keep every DocAgent step and its meaning; you may reorder them and set their priority.
- DocAgent can only do its listed steps. Anything else is a step for a person ("you").
- Be concrete: name the folders, functions, README sections and numbers from the facts.
- Answer with ONE JSON object and nothing else.`;

export function planPrompt(a: Assessment): string {
  const fixed = a.plan.filter((s) => s.who === "docagent");
  const issues = a.findings.filter((f) => f.severity !== "good");
  const good = a.findings.filter((f) => f.severity === "good");
  const c = a.context;
  const lines = [
    `Project: ${a.project}${a.remote ? " (a repository link, not on this computer)" : ""}`,
    `Overall documentation score: ${a.score}/100 (${a.grade}).`,
    `Scores: comments in code ${a.areas.code.score}, project docs ${a.areas.project.score}, docs for AI assistants ${a.areas.ai.score}, kept up to date ${a.areas.freshness.score}.`,
    `Code: ${a.code.files} files, ${a.code.symbols} functions and classes (tests excluded); ${a.code.publicDocumented} of ${a.code.publicSymbols} public ones have doc comments; ${a.code.brief} comments are one-liners; ${a.code.paramsUndocumented} documented functions don't describe their parameters.`,
    c.techStack.length ? `Tech stack: ${c.techStack.join(", ")}.` : "",
    c.entryPoints.length ? `Entry points: ${c.entryPoints.join(", ")}.` : "",
    c.folders.length ? `Folders (files): ${c.folders.map((f) => `${f.folder} (${f.files})`).join(", ")}.` : "",
    a.code.weakestFolders.length ? `Least-commented folders: ${a.code.weakestFolders.map((f) => `${f.folder} ${f.documented}/${f.total}`).join(", ")}.` : "",
    c.undocumented.length ? `Examples of undocumented public code: ${c.undocumented.map((u) => `${u.folder}: ${u.names.join(", ")}`).join("; ")}.` : "",
    a.docs.readme
      ? `README: ${a.docs.readme.file}, ${a.docs.readme.words} words, sections: ${a.docs.readme.sections.slice(0, 20).join(" | ") || "none"}; has install/usage section: ${a.docs.readme.hasUsage ? "yes" : "no"}; has overview/architecture: ${a.docs.readme.hasOverview ? "yes" : "no"}${a.docs.readme.commitsSince !== undefined ? `; last changed ${a.docs.readme.commitsSince} commits ago` : ""}.`
      : "README: none.",
    c.readmeHead ? `README beginning:\n"""\n${c.readmeHead}\n"""` : "",
    `Other docs: ${[...a.docs.aiFiles, a.docs.llmsTxt ? "llms.txt" : "", a.docs.docsFolder ? `${a.docs.docsFolder.path}/ (${a.docs.docsFolder.pages} pages)` : "", ...a.docs.other, a.docs.apiSpec ?? ""].filter(Boolean).join(", ") || "none"}.`,
    `Automatic updates: ${a.freshness.automatic ? "on" : "off"}.`,
    "",
    "Problems found:",
    ...issues.map((f) => `- [${f.severity}] ${f.title}: ${f.detail}`),
    good.length ? "Already good:" : "",
    ...good.map((f) => `- ${f.title}`),
    "",
    "DocAgent steps (fixed — keep all of them, use these ids):",
    ...fixed.map((s) => `- id "${s.id}": ${s.title}. ${s.detail}`),
    "",
    `Write the plan as JSON:
{
  "summary": "2-3 sentences: the state of the docs and what the plan achieves, using the numbers above",
  "steps": [
    { "id": "<DocAgent step id, or a new short id for a person's step>", "who": "docagent" | "you",
      "title": "<only for 'you' steps: an imperative title>",
      "why": "1-2 sentences on why this matters for THIS project",
      "actions": ["1 to ${MAX_ACTIONS} concrete actions or checks"],
      "priority": "now" | "next" | "later",
      "effort": "<rough effort for 'you' steps, e.g. '30 minutes'>" }
  ]
}
Order steps by priority. Add at most ${MAX_YOU_STEPS} "you" steps, for example: what to check or add when finishing the README draft (if DocAgent drafts one), which folders to review first, decisions or architecture worth writing down.`,
  ];
  return lines.filter((l) => l !== "").join("\n");
}

/** Write the plan with the chosen AI, or fall back to the review's own plan. */
export async function createFixPlan(a: Assessment, llm?: LLMConfig): Promise<FixPlan> {
  if (!llm || llm.provider === "none") return rulesPlan(a, "No AI was chosen, so this is DocAgent's standard plan. Pick an AI to get one written for this project.");
  const problem = await testConnection(llm);
  if (problem) return rulesPlan(a, `The AI isn't available (${problem.split("\n")[0]}), so this is DocAgent's standard plan.`);
  const provider = createLLMProvider(llm);
  provider.onEvent = () => undefined;
  const raw = await provider.infer(planPrompt(a), { system: PLAN_SYSTEM, maxTokens: 1800 }).catch(() => "");
  const plan = parsePlan(raw, a);
  if (!plan) return rulesPlan(a, "The AI's answer couldn't be used, so this is DocAgent's standard plan.");
  return { ...plan, source: "ai", plannedBy: aiLabel(llm) };
}

/** The review's plan, with priorities: DocAgent's steps now, a person's steps next. */
export function rulesPlan(a: Assessment, note?: string): FixPlan {
  const issues = a.findings.filter((f) => f.severity === "critical" || f.severity === "serious").length;
  return {
    source: "rules",
    note,
    summary: `The docs score ${a.score}/100${issues ? ` with ${issues} important problem${issues === 1 ? "" : "s"}` : ""}. DocAgent's steps run in this session; the rest are for you afterwards.`,
    steps: a.plan.map((s) => ({ ...s, priority: s.who === "docagent" ? "now" : "next", why: s.detail, actions: [] })),
  };
}

/** Lenient: accepts the JSON inside code fences or prose; keeps only what fits the review. */
export function parsePlan(raw: string, a: Assessment): Omit<FixPlan, "source"> | null {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  let data: { summary?: unknown; steps?: unknown };
  try {
    data = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(data.steps)) return null;
  const fixed = new Map(a.plan.filter((s) => s.who === "docagent").map((s) => [s.id, s]));
  const fixedYou = new Map(a.plan.filter((s) => s.who === "you").map((s) => [s.id, s]));
  const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");
  const priority = (v: unknown): Priority => (v === "now" || v === "next" || v === "later" ? v : "next");
  const actions = (v: unknown) => (Array.isArray(v) ? v.map((x) => text(x, 220)).filter(Boolean).slice(0, MAX_ACTIONS) : []);

  const steps: PlannedStep[] = [];
  const seen = new Set<string>();
  let you = 0;
  for (const item of data.steps as Array<Record<string, unknown>>) {
    if (!item || typeof item !== "object") continue;
    const id = text(item["id"], 40);
    const base = fixed.get(id);
    if (base && !seen.has(id)) {
      seen.add(id);
      steps.push({ ...base, priority: priority(item["priority"]), why: text(item["why"], 420) || base.detail, actions: actions(item["actions"]) });
      continue;
    }
    if (item["who"] !== "you" || you >= MAX_YOU_STEPS) continue;
    const title = text(item["title"], 140) || fixedYou.get(id)?.title || "";
    if (!title) continue;
    you++;
    steps.push({
      id: `you-${you}`,
      who: "you",
      title,
      detail: fixedYou.get(id)?.detail ?? "",
      fixes: fixedYou.get(id)?.fixes ?? [],
      priority: priority(item["priority"]),
      why: text(item["why"], 420),
      actions: actions(item["actions"]),
      effort: text(item["effort"], 40) || undefined,
    });
  }
  // DocAgent steps the AI left out are kept: they're what the setup choices come from.
  for (const [id, s] of fixed) if (!seen.has(id)) steps.push({ ...s, priority: "next", why: s.detail, actions: [] });
  const rank: Record<Priority, number> = { now: 0, next: 1, later: 2 };
  steps.sort((x, y) => rank[x.priority] - rank[y.priority]);
  return { summary: text(data.summary, 700) || rulesPlan(a).summary, steps };
}

export { choicesFromPlan };
