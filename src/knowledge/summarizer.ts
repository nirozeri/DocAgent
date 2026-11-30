import type { KnowledgeGraph, KnowledgeNode, NodeDoc, SolutionDoc } from "../models/index.js";
import type { LLMProvider } from "../llm/index.js";
import type { ReporterRegistry } from "../reporters/index.js";
import { createEvent } from "../reporters/index.js";
import { mapConcurrent } from "../concurrency.js";
import { sliceSource } from "./builder.js";
import {
  SYSTEM_PROMPT,
  classPrompt,
  filePrompt,
  functionPrompt,
  modulePrompt,
  parseResponse,
  solutionPrompt,
  type ParsedResponse,
  type SolutionFacts,
} from "./prompts.js";

/** Existing comments at least this long are trusted as-is (no LLM call). */
const TRUSTED_COMMENT_CHARS = 80;

export interface SummarizeOptions {
  llm: LLMProvider;
  concurrency: number;
  sources: Map<string, string>;
  facts: SolutionFacts;
  /** Docs from the previous run, keyed by node id; reused when the hash matches. */
  previous?: KnowledgeGraph | null;
  reporters?: ReporterRegistry;
  /** Called after each wave so progress can be checkpointed to disk. */
  onCheckpoint?: () => Promise<void>;
  /** Stops the run before the next AI request (the caller saves progress). */
  signal?: AbortSignal;
}

/** Thrown when the run is paused through `signal`; finished docs are kept. */
export class PausedError extends Error {
  constructor() {
    super("Paused");
    this.name = "PausedError";
  }
}

export interface SummarizeStats {
  llmCalls: number;
  reusedFromCache: number;
}

/**
 * Fill every node's doc bottom-up: functions/methods (callees first) →
 * classes → files → modules (deepest first) → solution. Each level's prompt
 * contains the finished docs of the level below.
 */
export async function summarizeGraph(graph: KnowledgeGraph, opts: SummarizeOptions): Promise<SummarizeStats> {
  const stats: SummarizeStats = { llmCalls: 0, reusedFromCache: 0 };
  const { nodes } = graph;
  const useLLM = opts.llm.name !== "none";

  const reuse = (node: KnowledgeNode): boolean => {
    const prev = opts.previous?.nodes[node.id];
    if (prev && prev.hash === node.hash && prev.doc.generatedBy === "llm") {
      node.doc = prev.doc;
      stats.reusedFromCache++;
      return true;
    }
    return false;
  };

  const ask = async (node: KnowledgeNode, prompt: string, maxTokens: number): Promise<ParsedResponse | null> => {
    if (!useLLM) return null;
    if (opts.signal?.aborted) throw new PausedError();
    opts.reporters?.emit(createEvent("llm:call", { file: node.path, method: node.name, level: node.level, promptLength: prompt.length }));
    const start = Date.now();
    const raw = await opts.llm.infer(prompt, { system: SYSTEM_PROMPT, maxTokens });
    stats.llmCalls++;
    opts.reporters?.emit(createEvent("llm:response", { file: node.path, method: node.name, level: node.level, duration: Date.now() - start, tokens: 0 }));
    return parseResponse(raw, (node.rawParams ?? []).map((p) => p.name));
  };

  const done = (pass: number, node: KnowledgeNode) =>
    opts.reporters?.emit(createEvent("item:done", { pass, file: node.path, name: node.name, level: node.level }));

  const runLevel = async (name: string, pass: number, items: KnowledgeNode[], fn: (n: KnowledgeNode) => Promise<void>) => {
    opts.reporters?.emit(createEvent("pass:start", { pass, name, total: items.length }));
    await mapConcurrent(items, opts.concurrency, async (node) => {
      if (!reuse(node)) await fn(node);
      done(pass, node);
    });
    await opts.onCheckpoint?.();
    opts.reporters?.emit(createEvent("pass:complete", { pass, summary: { documented: items.length } }));
  };

  const all = Object.values(nodes);

  // ─── Level 1: functions & methods, callees before callers ──────────────
  const symbols = all.filter((n) => n.level === "function" || n.level === "method");
  const waves = callOrderWaves(symbols);
  opts.reporters?.emit(createEvent("pass:start", { pass: 1, name: "Documenting functions & methods", total: symbols.length }));
  for (const wave of waves) {
    await mapConcurrent(wave, opts.concurrency, async (node) => {
      await documentSymbol(node);
      done(1, node);
    });
    await opts.onCheckpoint?.();
  }
  opts.reporters?.emit(createEvent("pass:complete", { pass: 1, summary: { documented: symbols.length } }));

  async function documentSymbol(node: KnowledgeNode): Promise<void> {
    if (reuse(node)) return;
    const existing = node.doc.generatedBy === "existing-comment" ? node.doc.summary : undefined;
    if (existing && existing.length >= TRUSTED_COMMENT_CHARS) return;
    const res = await ask(node, functionPrompt({
      node,
      body: sliceSource(opts.sources, node),
      className: node.level === "method" ? nodes[node.parent!]?.name : undefined,
      callees: node.calls.map((id) => nodes[id]!).filter(Boolean),
      existingComment: existing,
    }), 700);
    if (res) node.doc = withParamTypes(res.doc, node);
  }

  // ─── Level 2: classes ───────────────────────────────────────────────────
  await runLevel("Documenting classes & types", 2, all.filter((n) => n.level === "class"), async (node) => {
    const existing = node.doc.generatedBy === "existing-comment" ? node.doc.summary : undefined;
    const res = await ask(node, classPrompt(node, children(node, nodes), existing), 700);
    if (res) node.doc = res.doc;
  });

  // ─── Level 3: files ─────────────────────────────────────────────────────
  await runLevel("Documenting files", 3, all.filter((n) => n.level === "file"), async (node) => {
    const kids = children(node, nodes);
    const source = opts.sources.get(node.path) ?? "";
    // Files with little structure (scripts, configs, top-level code) need their source as context.
    const sourceHead = kids.length < 2 ? source.split("\n").slice(0, 150).join("\n") : undefined;
    const res = await ask(node, filePrompt(node, kids, {
      internal: node.dependsOn.map((id) => nodes[id]!).filter(Boolean),
      external: node.externalImports ?? [],
    }, sourceHead), 700);
    if (res) node.doc = res.doc;
    else if (node.doc.generatedBy === "template") node.doc = templateContainerDoc(node, kids);
  });

  // ─── Level 4: modules, deepest first so parents see finished children ──
  const modules = all.filter((n) => n.level === "module");
  const depths = [...new Set(modules.map(depth))].sort((a, b) => b - a);
  opts.reporters?.emit(createEvent("pass:start", { pass: 4, name: "Documenting modules", total: modules.length }));
  for (const d of depths) {
    await mapConcurrent(modules.filter((m) => depth(m) === d), opts.concurrency, async (node) => {
      await documentModule(node);
      done(4, node);
    });
    await opts.onCheckpoint?.();
  }
  opts.reporters?.emit(createEvent("pass:complete", { pass: 4, summary: { documented: modules.length } }));

  async function documentModule(node: KnowledgeNode): Promise<void> {
    if (reuse(node)) return;
    const kids = children(node, nodes);
    // Pass-through directories (e.g. Java's src/main/java/com) inherit their only child's doc.
    if (kids.length === 1 && kids[0]!.level === "module") {
      node.doc = { ...kids[0]!.doc };
      return;
    }
    const res = await ask(node, modulePrompt(node, kids, node.dependsOn.map((id) => nodes[id]!).filter(Boolean)), 1000);
    node.doc = res ? res.doc : templateContainerDoc(node, kids);
  }

  // ─── Level 5: solution ──────────────────────────────────────────────────
  opts.reporters?.emit(createEvent("pass:start", { pass: 5, name: "Documenting the solution", total: 1 }));
  const solution = nodes["solution"]!;
  const top = withSingleRootExpanded(children(solution, nodes), nodes);
  const edges = modules.flatMap((m) => m.dependsOn.map((d) => `${m.path} -> ${nodes[d]?.path ?? d}`));
  const prevSolution = opts.previous?.nodes["solution"];
  if (prevSolution && prevSolution.hash === solution.hash && prevSolution.doc.generatedBy === "llm" && opts.previous) {
    solution.doc = prevSolution.doc;
    graph.solution = { ...graph.solution, architecture: opts.previous.solution.architecture, gettingStarted: opts.previous.solution.gettingStarted };
    stats.reusedFromCache++;
  } else {
    const res = await ask(solution, solutionPrompt(opts.facts, top, edges, keyFiles(nodes, opts.facts.entryPoints, top)), 2000);
    if (res) {
      solution.doc = res.doc;
      graph.solution = mergeSolution(graph.solution, res, top);
    } else {
      solution.doc = templateContainerDoc(solution, top);
      graph.solution.architecture.overview = solution.doc.summary;
      graph.solution.architecture.components = top.map((c) => ({ name: c.name, moduleId: c.id, role: c.doc.summary }));
    }
  }
  done(5, solution);
  opts.reporters?.emit(createEvent("pass:complete", { pass: 5, summary: { documented: 1 } }));

  return stats;
}

// ─── Helpers ───────────────────────────────────────────────────────────────

function children(node: KnowledgeNode, nodes: Record<string, KnowledgeNode>): KnowledgeNode[] {
  return node.children.map((id) => nodes[id]!).filter(Boolean);
}

/**
 * Most repos keep everything under one folder (src/, lib/, the package name…).
 * Listing only that folder gives the overview nothing to work with, so its
 * sub-folders and files are listed too.
 */
function withSingleRootExpanded(top: KnowledgeNode[], nodes: Record<string, KnowledgeNode>): KnowledgeNode[] {
  const modules = top.filter((n) => n.level === "module");
  if (modules.length !== 1) return top;
  return [...top, ...children(modules[0]!, nodes)];
}

/** Entry points and the files the rest of the code depends on most — the overview should know them well. */
function keyFiles(nodes: Record<string, KnowledgeNode>, entryPoints: string[], alreadyListed: KnowledgeNode[]): KnowledgeNode[] {
  const listed = new Set(alreadyListed.map((n) => n.id));
  const files = Object.values(nodes).filter((n) => n.level === "file" && !listed.has(n.id));
  const incoming = new Map<string, number>();
  for (const f of Object.values(nodes)) if (f.level === "file") for (const d of f.dependsOn) incoming.set(d, (incoming.get(d) ?? 0) + 1);
  const entries = files.filter((f) => entryPoints.includes(f.path));
  const used = files.filter((f) => !entryPoints.includes(f.path) && (incoming.get(f.id) ?? 0) > 0)
    .sort((a, b) => (incoming.get(b.id) ?? 0) - (incoming.get(a.id) ?? 0));
  return [...entries, ...used].slice(0, 8);
}

function depth(node: KnowledgeNode): number {
  return node.path.split("/").length;
}

/**
 * Group symbols into waves so every callee is documented before its callers.
 * Cycles are broken by releasing the node with the fewest pending callees.
 */
export function callOrderWaves(symbols: KnowledgeNode[]): KnowledgeNode[][] {
  const pending = new Map(symbols.map((s) => [s.id, new Set(s.calls.filter((c) => c !== s.id))]));
  for (const deps of pending.values()) {
    for (const d of deps) if (!pending.has(d)) deps.delete(d);
  }
  const byId = new Map(symbols.map((s) => [s.id, s]));
  const waves: KnowledgeNode[][] = [];

  while (pending.size > 0) {
    let ready = [...pending.entries()].filter(([, deps]) => deps.size === 0).map(([id]) => id);
    if (ready.length === 0) {
      const [id] = [...pending.entries()].sort((a, b) => a[1].size - b[1].size)[0]!;
      ready = [id];
    }
    for (const id of ready) pending.delete(id);
    for (const deps of pending.values()) for (const id of ready) deps.delete(id);
    waves.push(ready.sort().map((id) => byId.get(id)!));
  }
  return waves;
}

function withParamTypes(doc: NodeDoc, node: KnowledgeNode): NodeDoc {
  if (!doc.params) return doc;
  const types = new Map((node.rawParams ?? []).map((p) => [p.name, p.type]));
  doc.params = doc.params.map((p) => ({ ...p, type: types.get(p.name) ?? p.type }));
  return doc;
}

/** No-LLM fallback for containers: list what's inside (names only, so text doesn't nest). */
function templateContainerDoc(node: KnowledgeNode, kids: KnowledgeNode[]): NodeDoc {
  const label = node.level === "solution" ? `${node.name}` : node.level === "module" ? `Folder ${node.path}` : `File ${node.path}`;
  if (kids.length === 0) return { summary: `${label}.`, generatedBy: "template" };
  const counts = new Map<string, number>();
  for (const k of kids) counts.set(k.level, (counts.get(k.level) ?? 0) + 1);
  const plural: Record<string, string> = { module: "folders", file: "files", class: "classes", function: "functions", method: "methods" };
  const breakdown = [...counts].map(([level, n]) => `${n} ${n === 1 ? level.replace("module", "folder") : plural[level]}`).join(", ");
  const names = kids.slice(0, 8).map((k) => k.name).join(", ");
  return { summary: `${label} contains ${breakdown}: ${names}${kids.length > 8 ? ", …" : ""}.`, generatedBy: "template" };
}

function mergeSolution(base: SolutionDoc, res: ParsedResponse, top: KnowledgeNode[]): SolutionDoc {
  const findModule = (name: string) =>
    top.find((t) => t.name.toLowerCase() === name.toLowerCase() || t.path.toLowerCase() === name.toLowerCase())?.id;
  return {
    ...base,
    architecture: {
      overview: res.doc.details ?? res.doc.summary,
      components: res.components.map((c) => ({ name: c.name, moduleId: findModule(c.name), role: c.role })),
      dataFlow: res.dataFlow,
      patterns: res.patterns,
    },
    gettingStarted: res.gettingStarted.length ? res.gettingStarted.map((s) => `- ${s}`).join("\n") : base.gettingStarted,
  };
}

/** Upper bound on AI requests the next summarizeGraph() run will make. */
export function estimatePendingCalls(graph: KnowledgeGraph, previous?: KnowledgeGraph | null): { pending: number; reusable: number } {
  let pending = 0;
  let reusable = 0;
  for (const node of Object.values(graph.nodes)) {
    const prev = previous?.nodes[node.id];
    if (prev && prev.hash === node.hash && prev.doc.generatedBy === "llm") { reusable++; continue; }
    const trusted = (node.level === "function" || node.level === "method") &&
      node.doc.generatedBy === "existing-comment" && node.doc.summary.length >= TRUSTED_COMMENT_CHARS;
    const passThrough = node.level === "module" && node.children.length === 1 && node.children[0]!.startsWith("module:");
    if (!trusted && !passThrough) pending++;
  }
  return { pending, reusable };
}
