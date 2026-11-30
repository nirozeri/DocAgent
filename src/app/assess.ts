import { execFile } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { KnowledgeGraph, KnowledgeNode } from "../models/index.js";
import { loadConfig } from "../config/index.js";
import { DocumentationEngine } from "../engine.js";
import { estimatePendingCalls } from "../knowledge/summarizer.js";
import { resolveSource } from "../source/index.js";
import { docsStatus } from "../auto/status.js";
import type { OutputChoice } from "./session.js";

const execFileAsync = promisify(execFile);

/**
 * "How is this project documented today?" — read before anything is configured.
 * Looks at doc comments in the code, the project's own docs (README, docs/),
 * files for AI assistants, and how far the docs lag behind the code. No AI is
 * used, nothing is written. Ends with an ordered plan; DocAgent's part of it
 * pre-fills the setup choices.
 */

export type Severity = "critical" | "serious" | "warning" | "good";
export type Area = "code" | "project" | "ai" | "freshness";

export interface Finding {
  id: string;
  area: Area;
  severity: Severity;
  title: string;
  detail: string;
}

export interface PlanStep {
  id: string;
  title: string;
  detail: string;
  /** docagent → DocAgent does it in this run · you → a manual follow-up. */
  who: "docagent" | "you";
  /** Setup choices this step needs (DocAgent steps). */
  apply?: { outputs?: OutputChoice[]; comments?: "branch" | "direct"; keep?: "commit" };
  /** Which findings it fixes. */
  fixes: string[];
}

export interface FolderCoverage {
  folder: string;
  documented: number;
  total: number;
}

export interface Assessment {
  project: string;
  repoPath: string;
  remote: boolean;
  analyzedAt: string;
  /** 0–100 */
  score: number;
  grade: "good" | "fair" | "poor";
  areas: Record<Area, { score: number; label: string; summary: string }>;
  code: {
    /** Source files read (test files are read but don't count towards coverage). */
    files: number;
    symbols: number;
    documented: number;
    publicSymbols: number;
    publicDocumented: number;
    /** Existing comments too short to explain much (DocAgent keeps them and adds detail). */
    brief: number;
    /** Functions with parameters whose comment doesn't mention them. */
    paramsUndocumented: number;
    byLanguage: Array<{ language: string; documented: number; total: number }>;
    weakestFolders: FolderCoverage[];
  };
  docs: {
    readme?: { file: string; words: number; sections: string[]; hasUsage: boolean; hasOverview: boolean; commitsSince?: number; changedAt?: string };
    aiFiles: string[];
    llmsTxt: boolean;
    docsFolder?: { path: string; pages: number };
    other: string[];
    apiSpec?: string;
  };
  freshness: { isGit: boolean; docagentRun?: string; docagentBehind?: number; automatic: boolean };
  /** AI requests a first full run would take (unchanged code is reused on later runs). */
  aiRequests: number;
  /** Facts for writing a plan (the AI may only use these). */
  context: {
    techStack: string[];
    entryPoints: string[];
    folders: Array<{ folder: string; files: number }>;
    /** Public functions/classes without a doc comment, a few per weakest folder. */
    undocumented: Array<{ folder: string; names: string[] }>;
    readmeHead?: string;
  };
  findings: Finding[];
  plan: PlanStep[];
}

const BRIEF_CHARS = 40;
const AI_FILES = ["AGENTS.md", "CLAUDE.md", ".github/copilot-instructions.md", ".cursorrules", ".cursor/rules", ".windsurfrules", "GEMINI.md"];
const OTHER_DOCS = ["CONTRIBUTING.md", "ARCHITECTURE.md", "CHANGELOG.md", "SECURITY.md", "docs/architecture.md", "ADR", "docs/adr"];
const API_SPECS = ["openapi.yaml", "openapi.yml", "openapi.json", "swagger.yaml", "swagger.json", "api/openapi.yaml", "docs/openapi.yaml"];

export async function assessProject(source: string, opts: { branch?: string; onStatus?: (msg: string) => void } = {}): Promise<Assessment> {
  const resolved = await resolveSource(source, { branch: opts.branch, onStatus: opts.onStatus });
  const repo = resolved.repoPath;
  opts.onStatus?.("Reading the code and its comments…");
  const config = await loadConfig({ repoPath: repo });
  config.llm = undefined;
  config.quiet = true;
  const engine = new DocumentationEngine(config);
  await engine.prepare();
  const graph = engine.analyzedGraph!;
  opts.onStatus?.("Looking at the existing docs…");

  const code = codeCoverage(graph);
  const docs = await projectDocs(repo);
  const status = resolved.cloned ? null : await docsStatus(repo).catch(() => null);
  const isGit = Boolean(resolved.commit);
  if (docs.readme && isGit && !resolved.cloned) Object.assign(docs.readme, await fileFreshness(repo, docs.readme.file));
  const freshness = {
    isGit,
    docagentRun: status?.latest?.startedAt,
    docagentBehind: status?.commitsBehind,
    automatic: Boolean(status?.hooks || status?.watcher),
  };

  const areas = scoreAreas(code, docs, freshness);
  const score = Math.round(areas.code.score * 0.4 + areas.project.score * 0.25 + areas.ai.score * 0.2 + areas.freshness.score * 0.15);
  const findings = findingsFor(code, docs, freshness);
  return {
    project: resolved.cloned ? path.basename(source).replace(/\.git$/, "") : path.basename(repo),
    repoPath: repo,
    remote: resolved.cloned,
    analyzedAt: new Date().toISOString(),
    score,
    grade: score >= 75 ? "good" : score >= 45 ? "fair" : "poor",
    areas,
    code,
    docs,
    freshness,
    aiRequests: estimatePendingCalls(graph, null).pending,
    context: await planContext(graph, code, repo, docs),
    findings,
    plan: planFor(findings, code, docs, freshness, resolved.cloned),
  };
}

// ─── Code comments ───────────────────────────────────────────────────────────

/** Tests don't need doc comments, so they don't count towards coverage. */
const TEST_PATH = /(^|\/)(tests?|__tests__|spec|specs|testing)\/|\.(test|spec)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$|Tests?\.(java|kt|cs)$/;

function isSymbol(n: KnowledgeNode): boolean {
  return (n.level === "function" || n.level === "method" || n.level === "class") && !TEST_PATH.test(n.path.split(path.sep).join("/"));
}

function isPublic(n: KnowledgeNode, nodes: Record<string, KnowledgeNode>): boolean {
  if (/^[_#]/.test(n.name)) return false;
  if (n.level === "method") {
    const parent = n.parent ? nodes[n.parent] : undefined;
    return parent ? isPublic(parent, nodes) : false;
  }
  // Languages without export keywords (Python, Go lower-case aside) count as public unless named private.
  if (n.exported !== undefined) return n.exported || ["python", "ruby"].includes(n.language ?? "");
  return true;
}

export function codeCoverage(graph: KnowledgeGraph): Assessment["code"] {
  const nodes = graph.nodes;
  const symbols = Object.values(nodes).filter(isSymbol);
  const documented = (n: KnowledgeNode) => n.doc.generatedBy === "existing-comment";
  const pub = symbols.filter((n) => isPublic(n, nodes));
  const byLang = new Map<string, { documented: number; total: number }>();
  const byFolder = new Map<string, FolderCoverage>();
  let brief = 0;
  let paramsUndocumented = 0;
  for (const n of symbols) {
    const lang = byLang.get(n.language ?? "other") ?? { documented: 0, total: 0 };
    lang.total++;
    const folder = path.posix.dirname(n.path.split(path.sep).join("/")) || ".";
    const f = byFolder.get(folder) ?? { folder, documented: 0, total: 0 };
    f.total++;
    if (documented(n)) {
      lang.documented++;
      f.documented++;
      if (n.doc.summary.length < BRIEF_CHARS) brief++;
      const params = (n.rawParams ?? []).map((p) => p.name).filter((x) => x && x !== "self" && x !== "this");
      if (n.level !== "class" && params.length && !params.some((p) => n.doc.summary.includes(p)) && !/@param|Args:|Parameters/i.test(n.doc.summary)) paramsUndocumented++;
    }
    byLang.set(n.language ?? "other", lang);
    byFolder.set(folder, f);
  }
  const weakestFolders = [...byFolder.values()]
    .filter((f) => f.total >= 3)
    .sort((a, b) => a.documented / a.total - b.documented / b.total || b.total - a.total)
    .slice(0, 5);
  return {
    files: graph.stats.files,
    symbols: symbols.length,
    documented: symbols.filter(documented).length,
    publicSymbols: pub.length,
    publicDocumented: pub.filter(documented).length,
    brief,
    paramsUndocumented,
    byLanguage: [...byLang.entries()].map(([language, v]) => ({ language, ...v })).sort((a, b) => b.total - a.total),
    weakestFolders,
  };
}

async function planContext(graph: KnowledgeGraph, code: Assessment["code"], repo: string, docs: Assessment["docs"]): Promise<Assessment["context"]> {
  const folders = new Map<string, number>();
  for (const n of Object.values(graph.nodes)) {
    if (n.level !== "file") continue;
    const dir = path.posix.dirname(n.path.split(path.sep).join("/"));
    const key = dir === "." ? "." : dir.split("/").slice(0, 2).join("/");
    folders.set(key, (folders.get(key) ?? 0) + 1);
  }
  const undocumented = code.weakestFolders.map((f) => ({
    folder: f.folder,
    names: Object.values(graph.nodes)
      .filter((n) => isSymbol(n) && isPublic(n, graph.nodes) && n.doc.generatedBy !== "existing-comment" && path.posix.dirname(n.path.split(path.sep).join("/")) === f.folder)
      .slice(0, 6)
      .map((n) => (n.level === "method" && n.parent ? `${graph.nodes[n.parent]?.name ?? ""}.${n.name}` : n.name)),
  })).filter((u) => u.names.length);
  const readmeHead = docs.readme
    ? (await fsp.readFile(path.join(repo, docs.readme.file), "utf-8").catch(() => "")).replace(/```[\s\S]*?```/g, "[code]").slice(0, 1200)
    : undefined;
  return {
    techStack: graph.solution.techStack.slice(0, 12),
    entryPoints: graph.solution.entryPoints.slice(0, 8),
    folders: [...folders.entries()].map(([folder, files]) => ({ folder, files })).sort((a, b) => b.files - a.files).slice(0, 15),
    undocumented,
    readmeHead,
  };
}

// ─── Project docs ────────────────────────────────────────────────────────────

async function projectDocs(repo: string): Promise<Assessment["docs"]> {
  const exists = (rel: string) => fs.existsSync(path.join(repo, rel));
  const readmeName = (await fsp.readdir(repo).catch(() => [] as string[])).find((f) => /^readme(\.(md|markdown|rst|txt|adoc))?$/i.test(f));
  let readme: Assessment["docs"]["readme"];
  if (readmeName) {
    const text = await fsp.readFile(path.join(repo, readmeName), "utf-8").catch(() => "");
    const prose = text.replace(/```[\s\S]*?```/g, "");
    const sections = [...prose.matchAll(/^#{1,3}\s+(.+?)\s*#*$/gm)].map((m) => m[1]!.trim()).slice(0, 40);
    const heads = sections.join(" | ").toLowerCase();
    readme = {
      file: readmeName,
      words: prose.split(/\s+/).filter(Boolean).length,
      sections,
      hasUsage: /install|getting started|quick ?start|usage|setup|how to (use|run)|build/.test(heads),
      hasOverview: /overview|architecture|how it works|design|concepts|about/.test(heads),
    };
  }
  let docsFolder: Assessment["docs"]["docsFolder"];
  for (const dir of ["docs", "doc", "documentation"]) {
    if (!exists(dir)) continue;
    const pages = await countDocs(path.join(repo, dir));
    if (pages) { docsFolder = { path: dir, pages }; break; }
  }
  return {
    readme,
    aiFiles: AI_FILES.filter(exists),
    llmsTxt: exists("llms.txt") || exists("docs/llms.txt") || exists("docs/ai/llms-full.txt"),
    docsFolder,
    other: OTHER_DOCS.filter(exists),
    apiSpec: API_SPECS.find(exists),
  };
}

async function countDocs(dir: string, depth = 0): Promise<number> {
  if (depth > 4) return 0;
  let n = 0;
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (e.isDirectory() && !e.name.startsWith(".") && e.name !== "node_modules") n += await countDocs(path.join(dir, e.name), depth + 1);
    else if (/\.(md|mdx|rst|adoc)$/i.test(e.name)) n++;
  }
  return n;
}

async function fileFreshness(repo: string, file: string): Promise<{ commitsSince?: number; changedAt?: string }> {
  try {
    const { stdout: last } = await execFileAsync("git", ["-C", repo, "log", "-1", "--format=%H %cI", "--", file]);
    const [hash, changedAt] = last.trim().split(" ");
    if (!hash) return {};
    const { stdout: count } = await execFileAsync("git", ["-C", repo, "rev-list", "--count", `${hash}..HEAD`]);
    return { commitsSince: Number(count.trim()) || 0, changedAt };
  } catch {
    return {};
  }
}

// ─── Scores, findings, plan ──────────────────────────────────────────────────

const pct = (a: number, b: number) => (b ? Math.round((a / b) * 100) : 100);

function scoreAreas(code: Assessment["code"], docs: Assessment["docs"], fresh: Assessment["freshness"]): Assessment["areas"] {
  const codeScore = Math.round(pct(code.publicDocumented, code.publicSymbols) * 0.7 + pct(code.documented, code.symbols) * 0.3);
  const r = docs.readme;
  const projectScore = (r ? 40 : 0) + (r && r.words >= 150 ? 20 : 0) + (r?.hasUsage ? 20 : 0) + (r?.hasOverview || docs.docsFolder || docs.other.includes("ARCHITECTURE.md") ? 20 : 0);
  const aiScore = (docs.aiFiles.length ? 60 : 0) + (docs.llmsTxt ? 40 : 0);
  // Without automation the best a project can score is "fair": docs drift the moment nobody remembers.
  let freshScore: number;
  if (fresh.automatic) freshScore = 100;
  else if (!fresh.isGit || !r || r.commitsSince === undefined) freshScore = 40;
  else freshScore = Math.max(10, 70 - Math.min(60, r.commitsSince * 2));
  const label = (s: number) => (s >= 75 ? "Good" : s >= 45 ? "Fair" : "Needs work");
  return {
    code: { score: codeScore, label: label(codeScore), summary: `${pct(code.publicDocumented, code.publicSymbols)}% of the public API has doc comments` },
    project: { score: projectScore, label: label(projectScore), summary: r ? `${r.file}, ${r.words.toLocaleString()} words${docs.docsFolder ? ` · ${docs.docsFolder.pages} pages in ${docs.docsFolder.path}/` : ""}` : "No README" },
    ai: { score: aiScore, label: label(aiScore), summary: docs.aiFiles.length || docs.llmsTxt ? [...docs.aiFiles, docs.llmsTxt ? "llms.txt" : ""].filter(Boolean).join(", ") : "Nothing for AI assistants yet" },
    freshness: { score: freshScore, label: label(freshScore), summary: fresh.automatic ? "Kept up to date automatically" : !fresh.isGit ? "Not a git repository — nothing tracks changes" : r?.commitsSince !== undefined ? `Nothing keeps them current · README last changed ${r.commitsSince} commit${r.commitsSince === 1 ? "" : "s"} ago` : "Nothing keeps the docs current" },
  };
}

function findingsFor(code: Assessment["code"], docs: Assessment["docs"], fresh: Assessment["freshness"]): Finding[] {
  const out: Finding[] = [];
  const pubPct = pct(code.publicDocumented, code.publicSymbols);
  const undocumented = code.publicSymbols - code.publicDocumented;
  if (code.symbols === 0) {
    out.push({ id: "no-code", area: "code", severity: "warning", title: "No functions or classes found", detail: "DocAgent couldn't find code it understands here." });
  } else if (pubPct < 30) {
    out.push({ id: "comments-low", area: "code", severity: "critical", title: pubPct === 0 ? "None of the public API has doc comments" : `Only ${pubPct}% of the public API has doc comments`, detail: `${undocumented.toLocaleString()} public functions and classes have no explanation in the code. Editors, code review and AI assistants show nothing when people use them.` });
  } else if (pubPct < 75) {
    out.push({ id: "comments-partial", area: "code", severity: "serious", title: `${pubPct}% of the public API has doc comments`, detail: `${undocumented.toLocaleString()} public functions and classes still have none.` });
  } else {
    out.push({ id: "comments-good", area: "code", severity: "good", title: `${pubPct}% of the public API has doc comments`, detail: "Good coverage. DocAgent keeps existing comments as they are." });
  }
  const worst = code.weakestFolders.filter((f) => pct(f.documented, f.total) < 50);
  if (worst.length) {
    out.push({ id: "folders", area: "code", severity: "warning", title: "Some parts of the code have almost no comments", detail: worst.map((f) => `${f.folder}: ${f.documented} of ${f.total}`).join(" · ") });
  }
  if (code.brief >= 5 || (code.documented && code.brief / code.documented > 0.3)) {
    out.push({ id: "brief", area: "code", severity: "warning", title: `${code.brief.toLocaleString()} comments are one-liners`, detail: "Short comments rarely explain parameters, results or side effects. DocAgent keeps them and adds the missing detail to the docs it writes." });
  }
  if (code.paramsUndocumented >= 5) {
    out.push({ id: "params", area: "code", severity: "warning", title: `${code.paramsUndocumented.toLocaleString()} documented functions don't describe their parameters`, detail: "The comment exists but says nothing about what to pass in." });
  }

  const r = docs.readme;
  if (!r) out.push({ id: "no-readme", area: "project", severity: "critical", title: "There's no README", detail: "Nothing tells a newcomer what the project is, how to run it, or where to start." });
  else {
    if (r.words < 150) out.push({ id: "readme-thin", area: "project", severity: "serious", title: `The README is very short (${r.words} words)`, detail: "It doesn't explain much beyond the name." });
    if (!r.hasUsage) out.push({ id: "readme-usage", area: "project", severity: "warning", title: "The README doesn't say how to install or run the project", detail: "No section such as “Getting started”, “Install” or “Usage”." });
    if (!r.hasOverview && !docs.docsFolder && !docs.other.includes("ARCHITECTURE.md")) out.push({ id: "no-overview", area: "project", severity: "serious", title: "Nothing explains how the code is organised", detail: "No architecture or overview section, no docs folder. People have to read the code to find their way." });
  }
  if (docs.docsFolder) out.push({ id: "docs-folder", area: "project", severity: "good", title: `${docs.docsFolder.pages} pages in ${docs.docsFolder.path}/`, detail: "Hand-written docs are kept as they are." });

  if (!docs.aiFiles.length) out.push({ id: "no-agents", area: "ai", severity: "serious", title: "No instructions for AI coding assistants", detail: "No AGENTS.md, CLAUDE.md or Copilot/Cursor rules, so assistants re-read the code every time and guess at its structure." });
  else out.push({ id: "agents", area: "ai", severity: "good", title: `AI assistant files: ${docs.aiFiles.join(", ")}`, detail: "DocAgent never overwrites an existing AGENTS.md." });
  if (!docs.llmsTxt) out.push({ id: "no-llms", area: "ai", severity: "warning", title: "No llms.txt", detail: "Chat assistants have no single file that describes the whole project." });

  if (fresh.automatic) out.push({ id: "auto", area: "freshness", severity: "good", title: "Docs are updated automatically", detail: "DocAgent runs after commits or while you work." });
  else {
    if (r?.commitsSince !== undefined && r.commitsSince >= 20) out.push({ id: "readme-stale", area: "freshness", severity: "serious", title: `The README hasn't changed in ${r.commitsSince} commits`, detail: `Last changed ${r.changedAt ? new Date(r.changedAt).toLocaleDateString() : "long ago"} while the code kept moving — parts are probably out of date.` });
    if (fresh.docagentBehind) out.push({ id: "docagent-behind", area: "freshness", severity: "warning", title: `DocAgent's docs are ${fresh.docagentBehind} commits behind`, detail: "The last run was before the latest changes." });
    if (fresh.isGit) out.push({ id: "no-auto", area: "freshness", severity: "warning", title: "Nothing keeps the docs up to date", detail: "Docs are only refreshed when someone remembers to." });
  }
  const order: Record<Severity, number> = { critical: 0, serious: 1, warning: 2, good: 3 };
  return out.sort((a, b) => order[a.severity] - order[b.severity]);
}

function planFor(findings: Finding[], code: Assessment["code"], docs: Assessment["docs"], fresh: Assessment["freshness"], remote: boolean): PlanStep[] {
  const has = (id: string) => findings.some((f) => f.id === id);
  const steps: PlanStep[] = [];
  const outputs: OutputChoice[] = ["assistant"];
  if (has("no-overview") || has("no-readme") || has("readme-thin") || !docs.docsFolder) outputs.push("website", "markdown");

  steps.push({
    id: "map",
    title: "Explain every function, file and folder, up to the big picture",
    detail: `DocAgent documents ${symbolsText(code.symbols)} bottom-up and writes an overview of the whole project. Existing comments are kept and used.`,
    who: "docagent",
    apply: { outputs },
    fixes: ["no-overview", "brief", "params", "folders"],
  });
  if (has("no-agents") || has("no-llms")) {
    steps.push({
      id: "assistant",
      title: "Create AGENTS.md and llms.txt for AI assistants",
      detail: "So Claude Code, Copilot, Cursor and chat assistants understand the project without re-reading the code.",
      who: "docagent",
      apply: { outputs: ["assistant"] },
      fixes: ["no-agents", "no-llms"],
    });
  }
  if (!remote && (has("comments-low") || has("comments-partial") || has("folders"))) {
    steps.push({
      id: "comments",
      title: `Add doc comments to ${code.publicSymbols - code.publicDocumented === 1 ? "the 1 undocumented public function or class" : `${(code.publicSymbols - code.publicDocumented).toLocaleString()} undocumented public functions and classes`}`,
      detail: "In each language's usual style, on a new git branch you review and merge. Existing comments are never changed.",
      who: "docagent",
      apply: { comments: "branch" },
      fixes: ["comments-low", "comments-partial", "folders"],
    });
  }
  if (!remote && fresh.isGit && !fresh.automatic) {
    steps.push({
      id: "auto",
      title: "Keep the docs up to date after every commit",
      detail: "Runs in the background; only changed code goes to the AI, so later runs are quick.",
      who: "docagent",
      apply: { keep: "commit" },
      fixes: ["no-auto", "readme-stale", "docagent-behind"],
    });
  }
  const readmeWork = has("no-readme") || has("readme-thin") || has("readme-usage") || has("readme-stale") || has("no-overview");
  if (readmeWork) {
    steps.push({
      id: "readme",
      title: has("no-readme") ? "Draft a README you can edit" : "Draft an updated README you can edit",
      detail: `From the docs it writes, DocAgent drafts a README — what the project is, how to install and run it (only commands found in the project), how it's organised, and where the docs are.${docs.readme ? " What your current README says is kept where it's still right." : ""} It's saved as README.draft.md; your ${docs.readme ? "README isn't changed" : "project gets no README until you save one"}.`,
      who: "docagent",
      apply: { outputs: ["readme"] },
      fixes: ["no-readme", "readme-thin", "readme-usage", "readme-stale", "no-overview"],
    });
    steps.push({
      id: "readme-finish",
      title: "Review and finish the README draft",
      detail: "Fill in the TODO lines, check the commands and wording, then save it as README.md.",
      who: "you",
      fixes: [],
    });
  }
  if (has("comments-low") || has("comments-partial")) {
    steps.push({
      id: "review",
      title: "Review and merge the doc-comment branch",
      detail: "Skim the new comments, fix anything the AI got wrong, then merge — they become part of the code.",
      who: "you",
      fixes: [],
    });
  }
  return steps;
}

function symbolsText(n: number): string {
  return n === 1 ? "the 1 function or class" : `${n.toLocaleString()} functions and classes`;
}

/** The setup choices for the chosen DocAgent steps of a plan. */
export function choicesFromPlan(plan: PlanStep[], chosen: string[]): { outputs: OutputChoice[]; comments: "off" | "branch" | "direct"; keep: "manual" | "commit" } {
  const steps = plan.filter((s) => s.who === "docagent" && chosen.includes(s.id));
  const outputs = new Set<OutputChoice>();
  let comments: "off" | "branch" | "direct" = "off";
  let keep: "manual" | "commit" = "manual";
  for (const s of steps) {
    for (const o of s.apply?.outputs ?? []) outputs.add(o);
    if (s.apply?.comments) comments = s.apply.comments;
    if (s.apply?.keep) keep = s.apply.keep;
  }
  if (!outputs.size) outputs.add("assistant");
  return { outputs: [...outputs], comments, keep };
}
