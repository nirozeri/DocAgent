import type { KnowledgeNode, NodeDoc } from "../models/index.js";

/** Bump when prompts change in a way that should invalidate cached docs. */
export const PROMPT_VERSION = "2";

export const SYSTEM_PROMPT = `You are a senior engineer writing reference documentation that other AI agents and new developers will rely on instead of reading the code.
Rules:
- Only state what the provided code and context show. Never invent behaviour, files, commands or dependencies.
- Be specific and dense: name the inputs, outputs, side effects and collaborators. No filler like "This function is responsible for".
- If something isn't shown, leave it out. Never write about what you don't know or can't see.
- Plain text only (no markdown, no code fences) inside each field.
- Answer ONLY in the requested line-tagged format.`;

/** Max characters of code body sent for a single function. */
const MAX_BODY_CHARS = 6000;
/** Max children listed for container levels before truncating. */
const MAX_LISTED_CHILDREN = 60;

export interface SymbolContext {
  node: KnowledgeNode;
  body: string;
  className?: string;
  /** Docs of functions this one calls (already documented — bottom-up). */
  callees: KnowledgeNode[];
  existingComment?: string;
}

export function functionPrompt(ctx: SymbolContext): string {
  const { node } = ctx;
  const lines = [
    `Document this ${node.level} from ${node.path} (${node.language}).`,
    ctx.className ? `It is a method of class ${ctx.className}.` : "",
    `Signature: ${node.signature}`,
    ctx.existingComment ? `Existing comment: ${ctx.existingComment}` : "",
    ctx.callees.length ? `It calls these already-documented functions:\n${ctx.callees.map((c) => `- ${c.name}: ${c.doc.summary}`).join("\n")}` : "",
    `Code:\n${truncate(ctx.body, MAX_BODY_CHARS)}`,
    "",
    "Respond with these tags, one per line (omit tags that do not apply; repeat PARAM/THROWS/SIDE_EFFECT as needed):",
    "SUMMARY: <one or two sentences: what it does and why>",
    "DETAILS: <how it works: key steps, edge cases, important behaviour>",
    ...(node.rawParams ?? []).map((p) => `PARAM ${p.name}: <meaning and constraints>`),
    "RETURNS: <what is returned and when>",
    "THROWS: <error and condition>",
    "SIDE_EFFECT: <I/O, mutation, network, global state>",
  ];
  return lines.filter((l) => l !== "").join("\n");
}

export function classPrompt(node: KnowledgeNode, members: KnowledgeNode[], existingComment?: string): string {
  const props = (node.rawParams ?? []).map((p) => `${p.name}: ${p.type}`).join(", ");
  return [
    `Document this class/type from ${node.path} (${node.language}) using the documentation of its members.`,
    `Name: ${node.name}`,
    node.extends ? `Extends: ${node.extends}` : "",
    node.implements?.length ? `Implements: ${node.implements.join(", ")}` : "",
    props ? `Fields: ${props}` : "",
    existingComment ? `Existing comment: ${existingComment}` : "",
    `Members:\n${listChildren(members, 5000)}`,
    "",
    "Respond with these tags, one per line (repeat RESPONSIBILITY/CONCEPT as needed):",
    "SUMMARY: <one or two sentences: what this type represents and why it exists>",
    "DETAILS: <lifecycle, state it holds, how members work together, how it is used>",
    "RESPONSIBILITY: <one responsibility>",
    "CONCEPT: <domain concept it models>",
  ].filter((l) => l !== "").join("\n");
}

export function filePrompt(node: KnowledgeNode, children: KnowledgeNode[], imports: { internal: KnowledgeNode[]; external: string[] }, sourceHead?: string): string {
  return [
    `Document this source file using the documentation of the symbols it contains.`,
    `File: ${node.path} (${node.language})`,
    imports.internal.length ? `Imports project files:\n${imports.internal.slice(0, 30).map((f) => `- ${f.path}: ${f.doc.summary}`).join("\n")}` : "",
    imports.external.length ? `External imports: ${imports.external.slice(0, 40).join(", ")}` : "",
    children.length ? `Contains:\n${listChildren(children, 7000)}` : "Contains no functions or classes.",
    sourceHead ? `Source (beginning):\n${truncate(sourceHead, 4000)}` : "",
    "",
    "Respond with these tags, one per line (repeat RESPONSIBILITY/CONCEPT as needed):",
    "SUMMARY: <one or two sentences: the file's role in the project>",
    "DETAILS: <what it provides, main flow, how the pieces relate, who would use it>",
    "RESPONSIBILITY: <one responsibility>",
    "CONCEPT: <domain concept>",
  ].filter((l) => l !== "").join("\n");
}

export function modulePrompt(node: KnowledgeNode, children: KnowledgeNode[], dependsOn: KnowledgeNode[]): string {
  return [
    `Document this module (directory) using the documentation of its files and sub-modules.`,
    `Module: ${node.path}`,
    `Contents:\n${listChildren(children, 9000)}`,
    dependsOn.length ? `Depends on modules:\n${dependsOn.map((m) => `- ${m.path}: ${m.doc.summary}`).join("\n")}` : "",
    "",
    "Respond with these tags, one per line (repeat RESPONSIBILITY/CONCEPT as needed):",
    "SUMMARY: <one or two sentences: what this module is for>",
    "DETAILS: <how its parts collaborate, naming the specific files and functions involved; main entry points into it; how other code uses it>",
    "RESPONSIBILITY: <one responsibility>",
    "CONCEPT: <domain concept>",
  ].filter((l) => l !== "").join("\n");
}

export interface SolutionFacts {
  name: string;
  techStack: string[];
  entryPoints: string[];
  readme?: string;
  manifests: Array<{ path: string; excerpt: string }>;
  infraSummary?: string;
  apiSummary?: string;
}

export function solutionPrompt(facts: SolutionFacts, children: KnowledgeNode[], moduleEdges: string[], keyFiles: KnowledgeNode[] = []): string {
  const hasSetupInfo = Boolean(facts.readme) || facts.manifests.length > 0;
  return [
    `Document this entire software solution using the documentation of its top-level modules and files.`,
    `Project: ${facts.name}`,
    `Languages and libraries found in the dependency list (not a complete picture): ${facts.techStack.join(", ") || "unknown"}`,
    facts.entryPoints.length ? `Likely entry points: ${facts.entryPoints.join(", ")}` : "",
    `Top-level contents:\n${listChildren(children, 9000)}`,
    keyFiles.length ? `Key files (entry points and the most-used files):\n${listChildren(keyFiles, 5000)}` : "",
    moduleEdges.length ? `Module dependencies:\n${moduleEdges.slice(0, 60).join("\n")}` : "",
    facts.infraSummary ? `Infrastructure: ${facts.infraSummary}` : "",
    facts.apiSummary ? `API: ${facts.apiSummary}` : "",
    ...facts.manifests.map((m) => `Manifest ${m.path}:\n${truncate(m.excerpt, 2000)}`),
    facts.readme ? `README (excerpt):\n${truncate(facts.readme, 4000)}` : "",
    "",
    "Respond with these tags, one per line (repeat COMPONENT/PATTERN/RESPONSIBILITY/CONCEPT/GETTING_STARTED as needed):",
    "SUMMARY: <two or three sentences: what the solution does, for whom, and how>",
    "DETAILS: <architecture overview: the main parts, then how a typical request or run flows through them step by step, naming the specific files and functions involved>",
    "Only mention files, folders and tools that appear above.",
    "Base every claim on the module and file documentation above. Don't decide which services or providers the code uses from the dependency list alone.",
    "COMPONENT <name>: <role> (name must be one of the top-level items listed above)",
    "DATA_FLOW: <how data moves through the system end to end>",
    "PATTERN: <architectural/design pattern evidenced by the code>",
    hasSetupInfo ? "GETTING_STARTED: <one setup/build/run/test step — ONLY commands present in the README or manifests>" : "",
    "RESPONSIBILITY: <one capability of the solution>",
    "CONCEPT: <domain concept or term with a short definition>",
  ].filter((l) => l !== "").join("\n");
}

/**
 * The children of a container, for its prompt. With a `budget`, each child also
 * brings its details and responsibilities (shortened to share the budget), so
 * what was learned at the lower level reaches the higher one — summaries alone
 * lose most of it on the way up.
 */
function listChildren(children: KnowledgeNode[], budget = 0): string {
  const listed = children.slice(0, MAX_LISTED_CHILDREN);
  const per = budget ? Math.max(160, Math.min(900, Math.floor(budget / Math.max(1, listed.length)))) : 0;
  const shown = listed.map((c) => {
    const label = c.level === "function" || c.level === "method" ? c.signature ?? c.name : c.level === "file" || c.level === "module" ? c.path : c.name;
    const lines = [`- [${c.level}] ${label}: ${c.doc.summary}`];
    if (per && c.doc.generatedBy !== "template") {
      if (c.doc.details) lines.push(`  Details: ${clip(c.doc.details, per)}`);
      if (c.doc.responsibilities?.length) lines.push(`  Responsibilities: ${clip(c.doc.responsibilities.join("; "), Math.floor(per / 2))}`);
    }
    return lines.join("\n");
  });
  if (children.length > MAX_LISTED_CHILDREN) shown.push(`- … ${children.length - MAX_LISTED_CHILDREN} more`);
  return shown.join("\n");
}

function clip(text: string, max: number): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, max).replace(/\s+\S*$/, "") + " …";
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, Math.floor(max * 0.7));
  const tail = text.slice(-Math.floor(max * 0.25));
  return `${head}\n… (truncated) …\n${tail}`;
}

// ─── Response parsing ──────────────────────────────────────────────────────

export interface ParsedResponse {
  doc: NodeDoc;
  components: Array<{ name: string; role: string }>;
  patterns: string[];
  dataFlow?: string;
  gettingStarted: string[];
}

const TAG_RE = /^\s*[-*]?\s*\**\s*(SUMMARY|DETAILS|PARAM|RETURNS|THROWS|SIDE_EFFECT|RESPONSIBILITY|CONCEPT|COMPONENT|DATA_FLOW|PATTERN|GETTING_STARTED)\b\s*([^:]*?)\**\s*:\s*(.*)$/i;

/**
 * Parse the line-tagged format. Lenient: tolerates markdown bold, bullets,
 * multi-line values (continuation lines are appended to the previous tag),
 * and falls back to the first paragraph as summary when no tags are found.
 */
export function parseResponse(raw: string, knownParams: string[] = []): ParsedResponse | null {
  const text = raw.replace(/^```\w*\n?|```$/gm, "").trim();
  if (!text) return null;

  const doc: NodeDoc = { summary: "", generatedBy: "llm" };
  const result: ParsedResponse = { doc, components: [], patterns: [], gettingStarted: [] };
  let last: { tag: string; apply: (extra: string) => void } | null = null;

  for (const line of text.split("\n")) {
    const m = line.match(TAG_RE);
    if (!m) {
      if (last && line.trim()) last.apply(" " + clean(line));
      continue;
    }
    const tag = m[1]!.toUpperCase();
    const arg = clean(m[2] ?? "");
    const value = clean(m[3] ?? "");
    last = applyTag(result, tag, arg, value, knownParams);
  }

  if (!doc.summary) {
    const firstParagraph = text.split(/\n\s*\n/)[0]!.replace(TAG_RE, "$3");
    doc.summary = clean(firstParagraph).slice(0, 600);
  }
  return doc.summary ? result : null;
}

function applyTag(r: ParsedResponse, tag: string, arg: string, value: string, knownParams: string[]): { tag: string; apply: (extra: string) => void } | null {
  const doc = r.doc;
  const push = (key: "throws" | "sideEffects" | "responsibilities" | "keyConcepts") => {
    if (isNone(value)) return null;
    const list = (doc[key] ??= []);
    list.push(value);
    const i = list.length - 1;
    return { tag, apply: (extra: string) => { list[i] += extra; } };
  };

  switch (tag) {
    case "SUMMARY":
      doc.summary = value;
      return { tag, apply: (e) => { doc.summary += e; } };
    case "DETAILS":
      doc.details = value;
      return { tag, apply: (e) => { doc.details += e; } };
    case "RETURNS":
      if (isNone(value)) return null;
      doc.returns = value;
      return { tag, apply: (e) => { doc.returns += e; } };
    case "PARAM": {
      const name = arg.replace(/[`'"]/g, "").trim();
      if (!name || (knownParams.length && !knownParams.includes(name))) return null;
      // Small models often repeat the name: "PARAM x: - x: the value"
      const description = value.replace(new RegExp(`^-?\\s*${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*:\\s*`), "");
      const entry = { name, type: "", description };
      (doc.params ??= []).push(entry);
      return { tag, apply: (e) => { entry.description += e; } };
    }
    case "THROWS": return push("throws");
    case "SIDE_EFFECT": return push("sideEffects");
    case "RESPONSIBILITY": return push("responsibilities");
    case "CONCEPT": return push("keyConcepts");
    case "COMPONENT": {
      if (!arg) return null;
      const comp = { name: arg, role: value };
      r.components.push(comp);
      return { tag, apply: (e) => { comp.role += e; } };
    }
    case "PATTERN":
      if (!isNone(value)) r.patterns.push(value);
      return null;
    case "DATA_FLOW":
      r.dataFlow = value;
      return { tag, apply: (e) => { r.dataFlow += e; } };
    case "GETTING_STARTED":
      if (!isNone(value)) r.gettingStarted.push(value);
      return null;
  }
  return null;
}

function clean(s: string): string {
  return s.replace(/\*\*/g, "").replace(/`/g, "").replace(/^\s*[-*•]\s+/, "").replace(/\s+-\s+(?=[A-Z])/g, " ").trim();
}

function isNone(v: string): boolean {
  return !v || /^(none|n\/a|nothing|-)\.?$/i.test(v);
}
