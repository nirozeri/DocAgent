import fsp from "node:fs/promises";
import path from "node:path";
import { stringify as yamlStringify } from "yaml";
import type { KnowledgeGraph, KnowledgeNode } from "../models/index.js";
import {
  ancestorsOf,
  cell,
  childrenOf,
  code,
  fileMdPath,
  linkLabel,
  mdLink,
  mermaidId,
  mermaidLabel,
  moduleLabel,
  moduleMdPath,
  modulesTopDown,
  nodesByLevel,
  oneLine,
  orphanFiles,
  reverseDependsOn,
  sourceRef,
  symbolAnchor,
} from "./graph-utils.js";

const MAX_DIAGRAM_EDGES = 80;

/** Write the hierarchical Markdown tree to <out>/markdown and <out>/mkdocs.yml. Returns absolute paths written. */
export async function renderMarkdown(graph: KnowledgeGraph, outputDir: string): Promise<string[]> {
  const mdDir = path.join(outputDir, "markdown");
  const pages = buildMarkdownPages(graph);
  const written: string[] = [];

  for (const [rel, content] of pages) {
    const full = path.join(mdDir, rel);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, content, "utf-8");
    written.push(path.resolve(full));
  }

  const mkdocsPath = path.join(outputDir, "mkdocs.yml");
  await fsp.writeFile(mkdocsPath, renderMkdocsYml(graph), "utf-8");
  written.push(path.resolve(mkdocsPath));
  return written;
}

/** Pure: page path (relative to markdown dir) → content. Sorted for deterministic output. */
export function buildMarkdownPages(graph: KnowledgeGraph): Map<string, string> {
  const pages = new Map<string, string>();
  const reverse = reverseDependsOn(graph);

  pages.set("index.md", renderIndex(graph));
  for (const m of modulesTopDown(graph)) pages.set(moduleMdPath(m.path), renderModule(graph, m, reverse));
  for (const f of nodesByLevel(graph, "file")) pages.set(fileMdPath(f.path), renderFile(graph, f, reverse));

  return new Map([...pages.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
}

// ─── Breadcrumbs ─────────────────────────────────────────────────────────────

function breadcrumbs(graph: KnowledgeGraph, page: string, node: KnowledgeNode): string {
  const parts: string[] = [];
  const chain = ancestorsOf(graph, node);
  const solution = graph.nodes[graph.rootId];
  if (solution && chain[0]?.id !== solution.id) chain.unshift(solution);
  for (const a of chain) parts.push(`[${linkLabel(crumbLabel(a))}](${mdLink(graph, page, a)})`);
  parts.push(linkLabel(crumbLabel(node)));
  return parts.join(" › ");
}

function crumbLabel(node: KnowledgeNode): string {
  if (node.level === "solution") return "Solution";
  if (node.level === "module") return node.path === "." ? "root" : path.posix.basename(node.path);
  if (node.level === "file") return path.posix.basename(node.path);
  return node.name;
}

// ─── Solution page ───────────────────────────────────────────────────────────

function renderIndex(graph: KnowledgeGraph): string {
  const page = "index.md";
  const solution = graph.nodes[graph.rootId];
  const sol = graph.solution;
  const out: string[] = [`# ${oneLine(graph.repo.name)}`, ""];

  if (solution?.doc.summary) out.push(oneLine(solution.doc.summary), "");
  if (solution?.doc.details && solution.doc.details !== sol.architecture.overview) out.push(solution.doc.details.trim(), "");

  out.push("| | |", "|---|---|");
  if (sol.techStack.length) out.push(`| **Tech stack** | ${cell(sol.techStack.join(", "))} |`);
  out.push(`| **Modules** | ${graph.stats.modules} |`);
  out.push(`| **Files** | ${graph.stats.files} |`);
  out.push(`| **Classes** | ${graph.stats.classes} |`);
  out.push(`| **Functions** | ${graph.stats.functions} |`);
  if (graph.repo.remoteUrl) out.push(`| **Repository** | ${cell(graph.repo.remoteUrl)} |`);
  out.push("");

  pushBullets(out, "Responsibilities", solution?.doc.responsibilities);
  pushBullets(out, "Key concepts", solution?.doc.keyConcepts);

  // Architecture
  const arch = sol.architecture;
  out.push("## Architecture", "");
  if (arch.overview) out.push(arch.overview.trim(), "");
  if (arch.components.length) {
    out.push("### Components", "", "| Component | Module | Role |", "|-----------|--------|------|");
    for (const c of arch.components) {
      const mod = c.moduleId ? graph.nodes[c.moduleId] : undefined;
      const modCell = mod ? `[${linkLabel(moduleLabel(graph, mod))}](${mdLink(graph, page, mod)})` : "—";
      out.push(`| ${cell(c.name)} | ${modCell} | ${cell(c.role)} |`);
    }
    out.push("");
  }
  if (arch.dataFlow) out.push("### Data flow", "", arch.dataFlow.trim(), "");
  if (arch.patterns.length) out.push("### Patterns", "", ...arch.patterns.map((p) => `- ${oneLine(p)}`), "");

  const diagram = moduleDiagram(graph);
  if (diagram) out.push("### Module dependencies", "", diagram, "");

  // Modules
  const modules = modulesTopDown(graph);
  if (modules.length) {
    out.push("## Modules", "", "| Module | Summary |", "|--------|---------|");
    for (const m of modules) out.push(`| [${linkLabel(moduleLabel(graph, m))}](${mdLink(graph, page, m)}) | ${cell(m.doc.summary)} |`);
    out.push("");
  }

  // Entry points
  if (sol.entryPoints.length) {
    out.push("## Entry points", "");
    for (const p of sol.entryPoints) {
      const node = graph.nodes[`file:${p}`];
      out.push(node ? `- [${code(p)}](${mdLink(graph, page, node)}) — ${oneLine(node.doc.summary)}` : `- ${code(p)}`);
    }
    out.push("");
  }

  if (sol.gettingStarted) out.push("## Getting started", "", sol.gettingStarted.trim(), "");
  if (sol.manifests.length) out.push("## Manifests", "", ...sol.manifests.map((m) => `- ${code(m)}`), "");

  // Infrastructure
  const infra = sol.infrastructure;
  if (infra && (infra.resources.length || infra.pipelines.length)) {
    out.push("## Infrastructure", "");
    if (infra.resources.length) {
      out.push("| Type | Name |", "|------|------|");
      for (const r of infra.resources) out.push(`| ${cell(r.type)} | ${cell(r.name)} |`);
      out.push("");
    }
    for (const p of infra.pipelines) {
      out.push(`- **Pipeline** ${code(p.file)} — trigger: ${oneLine(p.trigger)}; stages: ${p.stages.map(oneLine).join(" → ")}`);
    }
    if (infra.pipelines.length) out.push("");
  }

  // API
  if (sol.api?.endpoints.length) {
    out.push("## API", "", "| Method | Path | Description |", "|--------|------|-------------|");
    for (const ep of sol.api.endpoints) out.push(`| ${cell(ep.method)} | ${code(ep.path)} | ${cell(ep.description)} |`);
    out.push("");
  }

  const orphans = orphanFiles(graph);
  if (orphans.length) {
    out.push("## Other files", "");
    for (const f of orphans) out.push(`- [${code(f.path)}](${mdLink(graph, page, f)}) — ${oneLine(f.doc.summary)}`);
    out.push("");
  }

  return finish(out);
}

function moduleDiagram(graph: KnowledgeGraph): string | null {
  const edges: Array<[KnowledgeNode, KnowledgeNode]> = [];
  for (const m of nodesByLevel(graph, "module")) {
    for (const depId of [...m.dependsOn].sort()) {
      const dep = graph.nodes[depId];
      if (dep && dep.level === "module" && dep.id !== m.id) edges.push([m, dep]);
    }
  }
  if (edges.length === 0) return null;
  const shown = edges.slice(0, MAX_DIAGRAM_EDGES);
  const lines = ["```mermaid", `graph ${edges.length > 20 ? "LR" : "TD"}`];
  for (const [from, to] of shown) {
    lines.push(`  ${mermaidId(from.id)}[${mermaidLabel(moduleLabel(graph, from))}] --> ${mermaidId(to.id)}[${mermaidLabel(moduleLabel(graph, to))}]`);
  }
  lines.push("```");
  if (edges.length > shown.length) lines.push("", `_Showing ${shown.length} of ${edges.length} dependencies._`);
  return lines.join("\n");
}

// ─── Module page ─────────────────────────────────────────────────────────────

function renderModule(graph: KnowledgeGraph, mod: KnowledgeNode, reverse: Map<string, string[]>): string {
  const page = moduleMdPath(mod.path);
  const out: string[] = [breadcrumbs(graph, page, mod), "", `# ${moduleLabel(graph, mod)}`, ""];

  if (mod.doc.summary) out.push(oneLine(mod.doc.summary), "");
  if (mod.doc.details) out.push(mod.doc.details.trim(), "");
  pushBullets(out, "Responsibilities", mod.doc.responsibilities);
  pushBullets(out, "Key concepts", mod.doc.keyConcepts);

  const subs = childrenOf(graph, mod, "module");
  if (subs.length) {
    out.push("## Submodules", "", "| Module | Summary |", "|--------|---------|");
    for (const s of subs) out.push(`| [${linkLabel(moduleLabel(graph, s))}](${mdLink(graph, page, s)}) | ${cell(s.doc.summary)} |`);
    out.push("");
  }

  const files = childrenOf(graph, mod, "file");
  if (files.length) {
    out.push("## Files", "", "| File | Language | Summary |", "|------|----------|---------|");
    for (const f of files) {
      out.push(`| [${linkLabel(path.posix.basename(f.path))}](${mdLink(graph, page, f)}) | ${cell(f.language ?? "")} | ${cell(f.doc.summary)} |`);
    }
    out.push("");
  }

  pushNodeLinks(out, graph, page, "Depends on", mod.dependsOn, (n) => moduleLabel(graph, n));
  pushNodeLinks(out, graph, page, "Used by", reverse.get(mod.id) ?? [], (n) => (n.level === "module" ? moduleLabel(graph, n) : n.path));

  return finish(out);
}

// ─── File page ───────────────────────────────────────────────────────────────

function renderFile(graph: KnowledgeGraph, file: KnowledgeNode, reverse: Map<string, string[]>): string {
  const page = fileMdPath(file.path);
  const out: string[] = [breadcrumbs(graph, page, file), "", `# ${file.path}`, ""];

  const meta: string[] = [];
  if (file.language) meta.push(`**Language:** ${file.language}`);
  meta.push(`**Source:** ${code(sourceRef(file))}`);
  out.push(meta.join(" · "), "");

  if (file.doc.summary) out.push(oneLine(file.doc.summary), "");
  if (file.doc.details) out.push(file.doc.details.trim(), "");
  pushBullets(out, "Responsibilities", file.doc.responsibilities);
  pushBullets(out, "Key concepts", file.doc.keyConcepts);

  pushNodeLinks(out, graph, page, "Imports", file.dependsOn, (n) => n.path);
  if (file.externalImports?.length) out.push("**External imports:** " + file.externalImports.map(code).join(", "), "");
  pushNodeLinks(out, graph, page, "Imported by", reverse.get(file.id) ?? [], (n) => n.path);

  const classes = childrenOf(graph, file, "class");
  if (classes.length) {
    out.push("## Classes", "");
    for (const cls of classes) {
      out.push(`<a id="${symbolAnchor(cls)}"></a>`, "", `### ${cls.name}`, "");
      const heritage: string[] = [];
      if (cls.extends) heritage.push(`**Extends:** ${code(cls.extends)}`);
      if (cls.implements?.length) heritage.push(`**Implements:** ${cls.implements.map(code).join(", ")}`);
      heritage.push(`**Source:** ${code(sourceRef(cls))}`);
      out.push(heritage.join(" · "), "");
      if (cls.doc.summary) out.push(oneLine(cls.doc.summary), "");
      if (cls.doc.details) out.push(cls.doc.details.trim(), "");
      pushBullets(out, "Responsibilities", cls.doc.responsibilities, "**");
      for (const m of childrenOf(graph, cls, "method")) renderSymbol(graph, page, m, out, "####");
    }
  }

  const fns = childrenOf(graph, file, "function");
  if (fns.length) {
    out.push("## Functions", "");
    for (const fn of fns) renderSymbol(graph, page, fn, out, "###");
  }

  return finish(out);
}

function renderSymbol(graph: KnowledgeGraph, page: string, node: KnowledgeNode, out: string[], heading: string): void {
  out.push(`<a id="${symbolAnchor(node)}"></a>`, "", `${heading} ${code(node.signature || node.name)}`, "");
  if (node.doc.summary) out.push(oneLine(node.doc.summary), "");
  if (node.doc.details) out.push(node.doc.details.trim(), "");

  const params = node.doc.params?.length
    ? node.doc.params
    : (node.rawParams ?? []).map((p) => ({ name: p.name, type: p.type, description: p.optional ? "(optional)" : "" }));
  if (params.length) {
    out.push("| Parameter | Type | Description |", "|-----------|------|-------------|");
    for (const p of params) out.push(`| ${code(p.name)} | ${p.type ? code(p.type) : ""} | ${cell(p.description)} |`);
    out.push("");
  }

  const facts: string[] = [];
  if (node.doc.returns || node.returnType) {
    const rt = node.returnType ? code(node.returnType) : "";
    facts.push(`**Returns:** ${[rt, oneLine(node.doc.returns)].filter(Boolean).join(" — ")}`);
  }
  if (node.doc.throws?.length) facts.push(`**Throws:** ${node.doc.throws.map(oneLine).join("; ")}`);
  if (node.doc.sideEffects?.length) facts.push(`**Side effects:** ${node.doc.sideEffects.map(oneLine).join("; ")}`);
  if (node.calls.length) facts.push(`**Calls:** ${symbolLinks(graph, page, node.calls)}`);
  if (node.calledBy.length) facts.push(`**Called by:** ${symbolLinks(graph, page, node.calledBy)}`);
  facts.push(`**Source:** ${code(sourceRef(node))}`);
  out.push(facts.map((f) => `- ${f}`).join("\n"), "");
}

function symbolLinks(graph: KnowledgeGraph, page: string, ids: string[]): string {
  return [...ids]
    .sort()
    .map((id) => {
      const n = graph.nodes[id];
      if (!n) return code(id);
      const label = n.level === "method" ? (n.id.split("#")[1] ?? n.name) : n.name;
      return `[${code(label)}](${mdLink(graph, page, n)})`;
    })
    .join(", ");
}

// ─── mkdocs.yml ──────────────────────────────────────────────────────────────

type NavEntry = string | Record<string, NavEntry[] | string>;

export function renderMkdocsYml(graph: KnowledgeGraph): string {
  const nav: NavEntry[] = [{ Overview: "index.md" }];
  const root = graph.nodes[graph.rootId];
  const visited = new Set<string>();

  const moduleNav = (mod: KnowledgeNode): NavEntry => {
    visited.add(mod.id);
    const items: NavEntry[] = [{ Overview: moduleMdPath(mod.path) }];
    for (const f of childrenOf(graph, mod, "file")) items.push({ [path.posix.basename(f.path)]: fileMdPath(f.path) });
    for (const s of childrenOf(graph, mod, "module")) if (!visited.has(s.id)) items.push(moduleNav(s));
    return { [mod.path === "." ? "root" : path.posix.basename(mod.path)]: items };
  };

  const topModules = root ? childrenOf(graph, root, "module") : [];
  const modItems: NavEntry[] = topModules.map(moduleNav);
  for (const m of modulesTopDown(graph)) if (!visited.has(m.id)) modItems.push(moduleNav(m));
  if (modItems.length) nav.push({ Modules: modItems });

  const orphans = orphanFiles(graph);
  if (orphans.length) nav.push({ "Other files": orphans.map((f) => ({ [f.path]: fileMdPath(f.path) })) });

  const config: Record<string, unknown> = {
    site_name: graph.repo.name,
    site_description: oneLine(root?.doc.summary) || undefined,
    docs_dir: "markdown",
    ...(graph.repo.remoteUrl ? { repo_url: graph.repo.remoteUrl } : {}),
    // Only extensions bundled with MkDocs itself, so `mkdocs serve` works without extra installs.
    markdown_extensions: ["tables", "toc"],
    nav,
  };
  if (config.site_description === undefined) delete config.site_description;

  return yamlStringify(config, { lineWidth: 0 });
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function pushBullets(out: string[], title: string, items: string[] | undefined, style: "##" | "**" = "##"): void {
  if (!items?.length) return;
  out.push(style === "##" ? `## ${title}` : `**${title}:**`, "", ...items.map((i) => `- ${oneLine(i)}`), "");
}

function pushNodeLinks(
  out: string[],
  graph: KnowledgeGraph,
  page: string,
  title: string,
  ids: string[],
  label: (n: KnowledgeNode) => string,
): void {
  const nodes = [...new Set(ids)].map((id) => graph.nodes[id]).filter((n): n is KnowledgeNode => !!n);
  if (!nodes.length) return;
  nodes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  out.push(`**${title}:** ` + nodes.map((n) => `[${code(label(n))}](${mdLink(graph, page, n)})`).join(", "), "");
}

function finish(out: string[]): string {
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}
