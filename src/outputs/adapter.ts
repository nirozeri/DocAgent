import type {
  ArchitectureDoc,
  ClassDoc,
  CodeLevelDoc,
  DependencyEdge,
  DocumentationModel,
  FunctionDoc,
  KnowledgeGraph,
  KnowledgeNode,
  ModuleSummary,
  Param,
} from "../models/index.js";
import { childrenOf, modulesTopDown, nodesByLevel, oneLine } from "./graph-utils.js";

/** Convert the knowledge graph into the legacy DocumentationModel consumed by the HTML renderer. */
export function toDocumentationModel(graph: KnowledgeGraph): DocumentationModel {
  const solution = graph.nodes[graph.rootId];
  const sol = graph.solution;
  const files = nodesByLevel(graph, "file");
  const moduleNodes = modulesTopDown(graph);

  const fileDocs: CodeLevelDoc[] = files.map((f) => ({
    path: f.path,
    language: f.language ?? "unknown",
    summary: [f.doc.summary, f.doc.details].filter(Boolean).join("\n\n"),
    functions: childrenOf(graph, f, "function").map((fn) => toFunctionDoc(graph, fn)),
    classes: childrenOf(graph, f, "class").map((cls) => toClassDoc(graph, cls)),
  }));

  const modules: ModuleSummary[] = moduleNodes.map((m) => ({
    path: m.path,
    name: m.path === "." ? "root" : m.name,
    description: oneLine(m.doc.summary),
    files: childrenOf(graph, m, "file").map((f) => f.path),
    dependencies: m.dependsOn.map((id) => graph.nodes[id]?.path ?? id),
  }));

  const dependencyGraph: DependencyEdge[] = [];
  for (const m of moduleNodes) {
    for (const depId of [...m.dependsOn].sort()) {
      const dep = graph.nodes[depId];
      if (dep && dep.id !== m.id) dependencyGraph.push({ from: m.path, to: dep.path });
    }
  }

  const arch = sol.architecture;
  const architecture: ArchitectureDoc & {
    overview?: string;
    dataFlow?: string;
    componentDescriptions?: Array<{ name: string; description: string; role: string }>;
  } = {
    patterns: arch.patterns,
    decisions: [],
    components: arch.components.map((c) => c.name),
    overview: arch.overview || undefined,
    dataFlow: arch.dataFlow,
    componentDescriptions: arch.components.map((c) => ({
      name: c.name,
      description: c.role,
      role: c.moduleId ? (graph.nodes[c.moduleId]?.path ?? "") : "",
    })),
  };
  const hasArchitecture = !!(arch.overview || arch.components.length || arch.patterns.length || arch.dataFlow);

  return {
    projectOverview: {
      name: graph.repo.name,
      description: oneLine(solution?.doc.summary) || `Project with ${files.length} documented files across ${moduleNodes.length} modules.`,
      techStack: sol.techStack,
      entryPoints: sol.entryPoints,
      moduleCount: moduleNodes.length,
      fileCount: files.length,
    },
    fileDocs,
    modules,
    dependencyGraph,
    infrastructure: sol.infrastructure,
    architecture: hasArchitecture ? architecture : undefined,
    apiDoc: sol.api && sol.api.endpoints.length ? sol.api : undefined,
  };
}

function toFunctionDoc(graph: KnowledgeGraph, node: KnowledgeNode): FunctionDoc {
  const params: Param[] = node.rawParams ?? (node.doc.params ?? []).map((p) => ({ name: p.name, type: p.type, optional: false }));
  const paramNotes = (node.doc.params ?? [])
    .filter((p) => p.description)
    .map((p) => `${p.name}: ${oneLine(p.description)}`);
  const description = [
    oneLine(node.doc.summary),
    node.doc.details ? oneLine(node.doc.details) : "",
    paramNotes.length ? `Parameters — ${paramNotes.join("; ")}.` : "",
    node.doc.returns ? `Returns ${oneLine(node.doc.returns)}.` : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    name: node.name,
    signature: node.signature || node.name,
    description,
    params,
    returnType: node.returnType ?? "",
    calledBy: node.calledBy.map((id) => graph.nodes[id]?.name ?? id),
  };
}

function toClassDoc(graph: KnowledgeGraph, node: KnowledgeNode): ClassDoc {
  return {
    name: node.name,
    description: [node.doc.summary, node.doc.details].filter(Boolean).map(oneLine).join(" "),
    methods: childrenOf(graph, node, "method").map((m) => toFunctionDoc(graph, m)),
    properties: [],
  };
}
