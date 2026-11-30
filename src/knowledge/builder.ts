import { createHash } from "node:crypto";
import path from "node:path";
import type {
  KnowledgeNode,
  Language,
  NodeDoc,
  ParsedClass,
  ParsedFile,
  ParsedFunction,
} from "../models/index.js";
import { PROMPT_VERSION } from "./prompts.js";

/**
 * Deterministic skeleton of the knowledge graph: every node, its children,
 * resolved call/import edges and Merkle hashes. No LLM involved — docs are
 * filled with placeholders taken from existing code comments.
 */
export interface GraphSkeleton {
  nodes: Record<string, KnowledgeNode>;
  /** ids of top-level modules and root-level files (children of the solution). */
  topLevel: string[];
}

export function buildSkeleton(parsedFiles: ParsedFile[], sources: Map<string, string>): GraphSkeleton {
  const nodes: Record<string, KnowledgeNode> = {};
  const files = [...parsedFiles].sort((a, b) => a.path.localeCompare(b.path));

  // ─── Symbols and files ──────────────────────────────────────────────────
  for (const file of files) {
    const fileId = `file:${file.path}`;
    const fileNode = newNode(fileId, "file", path.basename(file.path), file.path, file.language);
    fileNode.source = { path: file.path, startLine: 1, endLine: (sources.get(file.path) ?? "").split("\n").length };
    fileNode.doc = placeholderDoc(fileCommentHeader(file), `File ${file.path}`);
    nodes[fileId] = fileNode;

    for (const cls of file.classes) {
      const classId = `class:${file.path}#${cls.name}`;
      if (nodes[classId]) continue; // duplicate names (e.g. partial classes) — keep first
      const clsNode = classNode(classId, cls, file);
      clsNode.parent = fileId;
      fileNode.children.push(classId);
      nodes[classId] = clsNode;

      for (const m of cls.methods) {
        const methodId = uniqueId(nodes, `method:${file.path}#${cls.name}.${m.name}`);
        const mNode = functionNode(methodId, "method", m, file);
        mNode.parent = classId;
        clsNode.children.push(methodId);
        nodes[methodId] = mNode;
      }
    }

    for (const fn of file.functions) {
      const fnId = uniqueId(nodes, `function:${file.path}#${fn.name}`);
      const fnNode = functionNode(fnId, "function", fn, file);
      fnNode.parent = fileId;
      fileNode.children.push(fnId);
      nodes[fnId] = fnNode;
    }
  }

  resolveCalls(nodes, files);
  resolveImports(nodes, files);

  // ─── Modules (directories) ──────────────────────────────────────────────
  const topLevel = buildModules(nodes, files);
  aggregateModuleDependencies(nodes);

  computeHashes(nodes, sources);
  return { nodes, topLevel };
}

// ─── Node construction ─────────────────────────────────────────────────────

function newNode(id: string, level: KnowledgeNode["level"], name: string, nodePath: string, language?: Language): KnowledgeNode {
  return {
    id,
    level,
    name,
    path: nodePath,
    language,
    children: [],
    calls: [],
    calledBy: [],
    dependsOn: [],
    hash: "",
    doc: { summary: "", generatedBy: "template" },
  };
}

function functionNode(id: string, level: "function" | "method", fn: ParsedFunction, file: ParsedFile): KnowledgeNode {
  const node = newNode(id, level, fn.name, file.path, file.language);
  const params = fn.params.map((p) => `${p.name}${p.optional ? "?" : ""}: ${p.type}`).join(", ");
  node.signature = `${fn.isAsync ? "async " : ""}${fn.name}(${params})${fn.returnType ? `: ${fn.returnType}` : ""}`;
  node.rawParams = fn.params;
  node.returnType = fn.returnType;
  node.isAsync = fn.isAsync;
  node.exported = fn.isExported;
  node.source = { path: file.path, startLine: fn.startLine, endLine: fn.endLine };
  node.doc = placeholderDoc(fn.comments.join(" "), `${level === "method" ? "Method" : "Function"} ${fn.name}`);
  return node;
}

function classNode(id: string, cls: ParsedClass, file: ParsedFile): KnowledgeNode {
  const node = newNode(id, "class", cls.name, file.path, file.language);
  node.exported = cls.isExported;
  node.extends = cls.extends;
  node.implements = cls.implements;
  node.rawParams = cls.properties;
  node.source = { path: file.path, startLine: cls.startLine, endLine: cls.endLine };
  node.doc = placeholderDoc(cls.comments.join(" "), `Class ${cls.name}`);
  return node;
}

function placeholderDoc(comment: string, fallback: string): NodeDoc {
  const text = comment.trim();
  return text
    ? { summary: text, generatedBy: "existing-comment" }
    : { summary: fallback, generatedBy: "template" };
}

function fileCommentHeader(file: ParsedFile): string {
  const first = file.comments[0];
  return first && first.line <= 3 ? first.text : "";
}

function uniqueId(nodes: Record<string, KnowledgeNode>, base: string): string {
  if (!nodes[base]) return base;
  let i = 2;
  while (nodes[`${base}~${i}`]) i++;
  return `${base}~${i}`;
}

// ─── Call resolution ───────────────────────────────────────────────────────

function resolveCalls(nodes: Record<string, KnowledgeNode>, files: ParsedFile[]): void {
  const byName = new Map<string, string[]>();
  for (const node of Object.values(nodes)) {
    if (node.level !== "function" && node.level !== "method") continue;
    const list = byName.get(node.name) ?? [];
    list.push(node.id);
    byName.set(node.name, list);
  }

  const callsById = new Map<string, string[]>();
  for (const file of files) {
    for (const fn of file.functions) callsById.set(`function:${file.path}#${fn.name}`, fn.calls ?? []);
    for (const cls of file.classes) {
      for (const m of cls.methods) callsById.set(`method:${file.path}#${cls.name}.${m.name}`, m.calls ?? []);
    }
  }

  for (const [id, calls] of callsById) {
    const caller = nodes[id];
    if (!caller) continue;
    const resolved = new Set<string>();
    for (const name of calls) {
      const candidates = (byName.get(name) ?? []).filter((c) => c !== id);
      const target = pickCallTarget(caller, candidates, nodes);
      if (target) resolved.add(target);
    }
    caller.calls = [...resolved].sort();
    for (const target of caller.calls) nodes[target]!.calledBy.push(id);
  }
  for (const node of Object.values(nodes)) node.calledBy.sort();
}

/** Prefer same class, then same file, then a unique match anywhere. Ambiguous → unresolved. */
function pickCallTarget(caller: KnowledgeNode, candidates: string[], nodes: Record<string, KnowledgeNode>): string | undefined {
  if (candidates.length === 0) return undefined;
  const sameClass = candidates.filter((c) => caller.parent && nodes[c]!.parent === caller.parent);
  if (sameClass.length === 1) return sameClass[0];
  const sameFile = candidates.filter((c) => nodes[c]!.path === caller.path);
  if (sameFile.length === 1) return sameFile[0];
  return candidates.length === 1 ? candidates[0] : undefined;
}

// ─── Import resolution ─────────────────────────────────────────────────────

function resolveImports(nodes: Record<string, KnowledgeNode>, files: ParsedFile[]): void {
  // Index files by extension-less path suffixes ("a/b/c", "b/c", "c") for fuzzy matching.
  const bySuffix = new Map<string, string[]>();
  for (const file of files) {
    const noExt = file.path.replace(/\.[^./]+$/, "");
    const parts = noExt.split("/");
    for (let i = 0; i < parts.length; i++) {
      const key = parts.slice(i).join("/");
      const list = bySuffix.get(key) ?? [];
      list.push(file.path);
      bySuffix.set(key, list);
    }
  }

  for (const file of files) {
    const fileNode = nodes[`file:${file.path}`]!;
    const internal = new Set<string>();
    const external = new Set<string>();

    for (const imp of file.imports) {
      const target = resolveImportSource(imp.source, file, bySuffix);
      if (target && target !== file.path) internal.add(`file:${target}`);
      else if (!target && !imp.source.startsWith(".")) external.add(imp.source);
    }

    fileNode.dependsOn = [...internal].sort();
    fileNode.externalImports = [...external].sort();
  }
}

function resolveImportSource(source: string, file: ParsedFile, bySuffix: Map<string, string[]>): string | undefined {
  const dir = path.posix.dirname(file.path);
  let key: string;

  if (source.startsWith(".")) {
    // Relative (TS/JS "./x", Python ".x"/"..x", C "./x.h")
    if (file.language === "python") {
      const dots = source.match(/^\.+/)![0].length;
      const rest = source.slice(dots).replace(/\./g, "/");
      const base = path.posix.join(dir, ...Array(Math.max(0, dots - 1)).fill(".."));
      key = path.posix.normalize(path.posix.join(base, rest));
    } else {
      key = path.posix.normalize(path.posix.join(dir, source));
    }
  } else if (file.language === "c" || file.language === "cpp") {
    key = path.posix.normalize(path.posix.join(dir, source));
    if (!bySuffix.has(key.replace(/\.[^./]+$/, ""))) key = source;
  } else {
    // Package-style: java.util.List, crate::a::b, github.com/x/y/pkg, a.b.c
    key = source.replace(/^crate::|^self::|^super::/, "").replace(/::|\./g, "/");
  }

  key = key.replace(/\.(ts|tsx|js|jsx|mjs|py|h|hpp)$/, "");
  const direct = bySuffix.get(key) ?? bySuffix.get(`${key}/index`) ?? bySuffix.get(`${key}/__init__`) ?? bySuffix.get(`${key}/mod`);
  if (direct && direct.length === 1) return direct[0];
  if (direct && direct.length > 1) {
    // Prefer the candidate closest to the importing file
    return [...direct].sort((a, b) => sharedPrefix(b, file.path) - sharedPrefix(a, file.path))[0];
  }
  return undefined;
}

function sharedPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return i;
}

// ─── Modules ───────────────────────────────────────────────────────────────

function buildModules(nodes: Record<string, KnowledgeNode>, files: ParsedFile[]): string[] {
  const topLevel: string[] = [];
  const moduleIdFor = (dir: string) => `module:${dir}`;

  const ensureModule = (dir: string): string | null => {
    if (dir === "." || dir === "") return null;
    const id = moduleIdFor(dir);
    if (!nodes[id]) {
      const mod = newNode(id, "module", path.posix.basename(dir), dir);
      mod.doc = { summary: `Directory ${dir}`, generatedBy: "template" };
      nodes[id] = mod;
      const parentId = ensureModule(path.posix.dirname(dir));
      if (parentId) {
        mod.parent = parentId;
        nodes[parentId]!.children.push(id);
      } else {
        mod.parent = "solution";
        topLevel.push(id);
      }
    }
    return id;
  };

  for (const file of files) {
    const fileId = `file:${file.path}`;
    const modId = ensureModule(path.posix.dirname(file.path));
    if (modId) {
      nodes[fileId]!.parent = modId;
      nodes[modId]!.children.push(fileId);
    } else {
      nodes[fileId]!.parent = "solution";
      topLevel.push(fileId);
    }
  }

  for (const node of Object.values(nodes)) {
    if (node.level === "module") node.children.sort(childOrder);
  }
  return topLevel.sort(childOrder);
}

/** Sub-modules first, then files, each alphabetically. */
function childOrder(a: string, b: string): number {
  const am = a.startsWith("module:") ? 0 : 1;
  const bm = b.startsWith("module:") ? 0 : 1;
  return am - bm || a.localeCompare(b);
}

function aggregateModuleDependencies(nodes: Record<string, KnowledgeNode>): void {
  for (const mod of Object.values(nodes)) {
    if (mod.level !== "module") continue;
    const deps = new Set<string>();
    for (const childId of mod.children) {
      const child = nodes[childId]!;
      if (child.level !== "file") continue;
      for (const dep of child.dependsOn) {
        const depModule = nodes[dep]?.parent;
        if (depModule && depModule !== mod.id && depModule !== "solution") deps.add(depModule);
      }
    }
    mod.dependsOn = [...deps].sort();
  }
}

// ─── Hashes ────────────────────────────────────────────────────────────────

/**
 * Merkle hashes: a node's hash changes when its own content, any child, or
 * (for functions) any callee body changes. Unchanged hash ⇒ reuse cached doc.
 */
function computeHashes(nodes: Record<string, KnowledgeNode>, sources: Map<string, string>): void {
  const ownHash = new Map<string, string>();
  for (const node of Object.values(nodes)) {
    if (node.level === "function" || node.level === "method") {
      ownHash.set(node.id, sha(node.signature ?? "", sliceSource(sources, node)));
    }
  }

  const memo = new Map<string, string>();
  const hashOf = (id: string): string => {
    const cached = memo.get(id);
    if (cached) return cached;
    const node = nodes[id]!;
    let h: string;
    switch (node.level) {
      case "function":
      case "method":
        h = sha(PROMPT_VERSION, ownHash.get(id)!, ...node.calls.map((c) => ownHash.get(c) ?? ""));
        break;
      case "class":
        h = sha(PROMPT_VERSION, node.name, node.extends ?? "", JSON.stringify(node.rawParams ?? []), ...node.children.map(hashOf));
        break;
      case "file":
        h = sha(PROMPT_VERSION, node.path, sources.get(node.path) ?? "", ...node.children.map(hashOf));
        break;
      default:
        h = sha(PROMPT_VERSION, node.path, ...node.dependsOn, ...node.children.map(hashOf));
    }
    memo.set(id, h);
    node.hash = h;
    return h;
  };

  for (const id of Object.keys(nodes)) hashOf(id);
}

export function sliceSource(sources: Map<string, string>, node: KnowledgeNode): string {
  if (!node.source) return "";
  const lines = (sources.get(node.source.path) ?? "").split("\n");
  return lines.slice(node.source.startLine - 1, node.source.endLine).join("\n");
}

export function sha(...parts: string[]): string {
  const h = createHash("sha256");
  for (const p of parts) h.update(p).update("\0");
  return h.digest("hex").slice(0, 16);
}
