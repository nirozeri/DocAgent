import type { ApiDoc, InfraDoc, KnowledgeGraph, Language, ParsedFile } from "../models/index.js";
import { KNOWLEDGE_SCHEMA_VERSION } from "../models/index.js";
import { buildSkeleton, sha } from "./builder.js";
import { PROMPT_VERSION, type SolutionFacts } from "./prompts.js";

export { summarizeGraph, estimatePendingCalls, PausedError } from "./summarizer.js";
export { collectSolutionFacts } from "./solution-facts.js";
export { buildSkeleton } from "./builder.js";

export interface GraphInput {
  repoRoot: string;
  parsedFiles: ParsedFile[];
  sources: Map<string, string>;
  facts: SolutionFacts;
  infra?: InfraDoc;
  api?: ApiDoc;
  version: string;
  repoMeta?: { remoteUrl?: string; branch?: string; commit?: string };
  llm?: { provider: string; model: string };
}

/** Build the full (not yet summarized) knowledge graph including the solution node. */
export function createKnowledgeGraph(input: GraphInput): KnowledgeGraph {
  const { nodes, topLevel } = buildSkeleton(input.parsedFiles, input.sources);
  const { facts } = input;

  nodes["solution"] = {
    id: "solution",
    level: "solution",
    name: facts.name,
    path: ".",
    children: topLevel,
    calls: [],
    calledBy: [],
    dependsOn: [],
    hash: sha(
      PROMPT_VERSION,
      ...topLevel.map((id) => nodes[id]!.hash),
      facts.readme ?? "",
      JSON.stringify(facts.manifests),
      facts.infraSummary ?? "",
      facts.apiSummary ?? "",
    ),
    doc: { summary: `The ${facts.name} project.`, generatedBy: "template" },
  };

  const all = Object.values(nodes);
  const byLanguage: Partial<Record<Language, number>> = {};
  for (const f of input.parsedFiles) byLanguage[f.language] = (byLanguage[f.language] ?? 0) + 1;

  return {
    schemaVersion: KNOWLEDGE_SCHEMA_VERSION,
    generator: { name: "docagent", version: input.version, promptVersion: PROMPT_VERSION },
    generatedAt: new Date().toISOString(),
    repo: { name: facts.name, root: input.repoRoot, ...input.repoMeta },
    llm: input.llm,
    stats: {
      files: all.filter((n) => n.level === "file").length,
      modules: all.filter((n) => n.level === "module").length,
      classes: all.filter((n) => n.level === "class").length,
      functions: all.filter((n) => n.level === "function" || n.level === "method").length,
      byLanguage,
      llmCalls: 0,
      reusedFromCache: 0,
    },
    rootId: "solution",
    nodes,
    solution: {
      techStack: facts.techStack,
      entryPoints: facts.entryPoints,
      manifests: facts.manifests.map((m) => m.path),
      architecture: { overview: "", components: [], patterns: [] },
      gettingStarted: scriptsFallback(facts),
      infrastructure: input.infra,
      api: input.api && input.api.endpoints.length ? input.api : undefined,
    },
  };
}

/** Evidence-only getting-started hints from package.json scripts. */
function scriptsFallback(facts: SolutionFacts): string | undefined {
  const pkg = facts.manifests.find((m) => m.path === "package.json");
  if (!pkg) return undefined;
  try {
    const scripts = (JSON.parse(pkg.excerpt) as { scripts?: Record<string, string> }).scripts ?? {};
    const lines = Object.keys(scripts).map((s) => `- \`npm run ${s}\` — ${scripts[s]}`);
    return lines.length ? ["- `npm install`", ...lines].join("\n") : undefined;
  } catch {
    return undefined;
  }
}
