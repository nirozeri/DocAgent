import path from "node:path";
import type { KnowledgeGraph, KnowledgeNode, NodeLevel } from "../models/index.js";

// ─── Graph navigation helpers shared by all output renderers ─────────────────

export function getNode(graph: KnowledgeGraph, id: string): KnowledgeNode | undefined {
  return graph.nodes[id];
}

export function compareNodes(a: KnowledgeNode, b: KnowledgeNode): number {
  if (a.path !== b.path) return a.path < b.path ? -1 : 1;
  const la = a.source?.startLine ?? 0;
  const lb = b.source?.startLine ?? 0;
  if (la !== lb) return la - lb;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

/** All nodes of the given level, sorted deterministically by path then position. */
export function nodesByLevel(graph: KnowledgeGraph, level: NodeLevel): KnowledgeNode[] {
  return Object.values(graph.nodes).filter((n) => n.level === level).sort(compareNodes);
}

/** Resolved child nodes, optionally filtered by level, sorted deterministically. */
export function childrenOf(graph: KnowledgeGraph, node: KnowledgeNode, level?: NodeLevel | NodeLevel[]): KnowledgeNode[] {
  const levels = level === undefined ? null : Array.isArray(level) ? level : [level];
  return node.children
    .map((id) => graph.nodes[id])
    .filter((n): n is KnowledgeNode => !!n && (!levels || levels.includes(n.level)))
    .sort(compareNodes);
}

/** Ancestors from the solution down to (but excluding) the node itself. */
export function ancestorsOf(graph: KnowledgeGraph, node: KnowledgeNode): KnowledgeNode[] {
  const chain: KnowledgeNode[] = [];
  const seen = new Set<string>([node.id]);
  let current = node.parent ? graph.nodes[node.parent] : undefined;
  while (current && !seen.has(current.id)) {
    chain.unshift(current);
    seen.add(current.id);
    current = current.parent ? graph.nodes[current.parent] : undefined;
  }
  return chain;
}

/** Nearest enclosing file node for function/method/class nodes (or the node itself if it is a file). */
export function fileOf(graph: KnowledgeGraph, node: KnowledgeNode): KnowledgeNode | undefined {
  if (node.level === "file") return node;
  const fileId = `file:${node.path}`;
  if (graph.nodes[fileId]) return graph.nodes[fileId];
  return ancestorsOf(graph, node).reverse().find((n) => n.level === "file");
}

/** Map of node id → ids of nodes whose dependsOn includes it. */
export function reverseDependsOn(graph: KnowledgeGraph): Map<string, string[]> {
  const rev = new Map<string, string[]>();
  for (const n of Object.values(graph.nodes)) {
    for (const dep of n.dependsOn) {
      if (!rev.has(dep)) rev.set(dep, []);
      rev.get(dep)!.push(n.id);
    }
  }
  for (const list of rev.values()) list.sort();
  return rev;
}

/**
 * Module nodes in top-down depth-first order starting at the solution.
 * Modules not reachable from the solution are appended in path order.
 */
export function modulesTopDown(graph: KnowledgeGraph): KnowledgeNode[] {
  const out: KnowledgeNode[] = [];
  const seen = new Set<string>();
  const visit = (node: KnowledgeNode) => {
    for (const child of childrenOf(graph, node, "module")) {
      if (seen.has(child.id)) continue;
      seen.add(child.id);
      out.push(child);
      visit(child);
    }
  };
  const root = graph.nodes[graph.rootId];
  if (root) visit(root);
  for (const m of nodesByLevel(graph, "module")) {
    if (!seen.has(m.id)) {
      seen.add(m.id);
      out.push(m);
      visit(m);
    }
  }
  return out;
}

/** Files that are not children of any module (defensive; normally empty). */
export function orphanFiles(graph: KnowledgeGraph): KnowledgeNode[] {
  const owned = new Set<string>();
  for (const m of nodesByLevel(graph, "module")) for (const c of m.children) owned.add(c);
  const root = graph.nodes[graph.rootId];
  if (root) for (const c of root.children) owned.add(c);
  return nodesByLevel(graph, "file").filter((f) => !owned.has(f.id));
}

export function sourceRef(node: KnowledgeNode): string {
  if (!node.source) return node.path;
  const { path: p, startLine, endLine } = node.source;
  return startLine === endLine ? `${p}:${startLine}` : `${p}:${startLine}-${endLine}`;
}

/** Human label for a module (root module shows as the repo name). */
export function moduleLabel(graph: KnowledgeGraph, node: KnowledgeNode): string {
  return node.path === "." || node.path === "" ? `${graph.repo.name} (root)` : node.path;
}

// ─── Markdown tree paths (relative to <out>/markdown) ────────────────────────

export function moduleMdPath(dir: string): string {
  return dir === "." || dir === "" ? "modules/_root.md" : `modules/${toPosix(dir)}.md`;
}

export function fileMdPath(filePath: string): string {
  return `files/${toPosix(filePath)}.md`;
}

/** Anchor id used for function/method/class headings inside a file page. */
export function symbolAnchor(node: KnowledgeNode): string {
  const raw = node.level === "method" ? `${node.level}-${node.id.split("#")[1] ?? node.name}` : `${node.level}-${node.name}`;
  return raw.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "").toLowerCase();
}

/** Markdown-tree page (relative to markdown dir) + optional anchor for any node. */
export function mdTarget(graph: KnowledgeGraph, node: KnowledgeNode): { page: string; anchor?: string } {
  switch (node.level) {
    case "solution":
      return { page: "index.md" };
    case "module":
      return { page: moduleMdPath(node.path) };
    case "file":
      return { page: fileMdPath(node.path) };
    default: {
      const file = fileOf(graph, node);
      return { page: fileMdPath(file?.path ?? node.path), anchor: symbolAnchor(node) };
    }
  }
}

/** Relative link from one markdown page to a node. */
export function mdLink(graph: KnowledgeGraph, fromPage: string, node: KnowledgeNode): string {
  const target = mdTarget(graph, node);
  const rel = target.page === fromPage ? "" : path.posix.relative(path.posix.dirname(fromPage), target.page);
  return `${rel}${target.anchor ? `#${target.anchor}` : ""}` || "#";
}

// ─── Text helpers ────────────────────────────────────────────────────────────

export function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/** Collapse whitespace into a single line (for list items / table cells). */
export function oneLine(s: string | undefined): string {
  return (s ?? "").replace(/\s+/g, " ").trim();
}

/** Escape text for a Markdown table cell. */
export function cell(s: string | undefined): string {
  return oneLine(s).replace(/\|/g, "\\|");
}

/** Inline code span that survives backticks in the content. */
export function code(s: string): string {
  const text = oneLine(s);
  if (!text.includes("`")) return `\`${text}\``;
  return `\`\` ${text} \`\``;
}

/** Escape characters that would break a Markdown link label. */
export function linkLabel(s: string): string {
  return oneLine(s).replace(/([[\]\\])/g, "\\$1");
}

/** Mermaid-safe node id. */
export function mermaidId(s: string): string {
  return "n_" + s.replace(/[^a-zA-Z0-9]/g, "_").replace(/_+/g, "_");
}

/** Mermaid-safe quoted label. */
export function mermaidLabel(s: string): string {
  return `"${s.replace(/"/g, "'")}"`;
}

/** Truncate a list, appending "… N more" when it exceeds max. */
export function truncateList<T>(items: T[], max: number, render: (item: T) => string): string[] {
  const lines = items.slice(0, max).map(render);
  if (items.length > max) lines.push(`- … ${items.length - max} more`);
  return lines;
}

/**
 * "Documented at commit a1b2c3d (main)." — tells readers (and AIs) which code the docs describe.
 * No date, so unchanged code gives byte-identical files. Empty outside git.
 */
export function provenanceLine(graph: KnowledgeGraph): string {
  if (!graph.repo.commit) return "";
  const branch = graph.repo.branch && graph.repo.branch !== "HEAD" ? ` (${graph.repo.branch})` : "";
  return `Documented at commit ${graph.repo.commit.slice(0, 7)}${branch}.`;
}
