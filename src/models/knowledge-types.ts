// ─── Knowledge Graph Types ───────────────────────────────────────────────────
//
// The knowledge graph is DocAgent's core artifact: a multi-level, bottom-up
// documentation tree designed for AI consumption. Each level is summarized
// using the already-written docs of the level below it:
//
//   function / method → class → file → module (directory, nested) → solution
//
// Every node carries a Merkle-style content hash so unchanged parts are never
// re-sent to the LLM on subsequent runs.

import type { Language, Param } from "./parser-types.js";
import type { ApiDoc, InfraDoc } from "./doc-model-types.js";

export const KNOWLEDGE_SCHEMA_VERSION = "1.0";

export type NodeLevel = "function" | "method" | "class" | "file" | "module" | "solution";

/** Order in which levels are documented (lower levels first). */
export const LEVEL_ORDER: NodeLevel[] = ["function", "method", "class", "file", "module", "solution"];

export interface SourceRef {
  /** Repo-relative file path. */
  path: string;
  /** 1-indexed, inclusive. */
  startLine: number;
  endLine: number;
}

export interface ParamDoc {
  name: string;
  type: string;
  description: string;
}

export interface NodeDoc {
  /** One or two plain sentences. Always present. */
  summary: string;
  /** Longer explanation (how it works, important behaviour). */
  details?: string;
  /** function/method only. */
  params?: ParamDoc[];
  returns?: string;
  throws?: string[];
  sideEffects?: string[];
  /** class/file/module/solution: what this unit is responsible for. */
  responsibilities?: string[];
  /** Domain concepts introduced or used here. */
  keyConcepts?: string[];
  /** Where the doc came from. */
  generatedBy: "llm" | "existing-comment" | "template";
}

export interface KnowledgeNode {
  /**
   * Stable id. Formats:
   *   function: "function:<path>#<name>"
   *   method:   "method:<path>#<Class>.<name>"
   *   class:    "class:<path>#<Class>"
   *   file:     "file:<path>"
   *   module:   "module:<dir>"   (root dir is "module:.")
   *   solution: "solution"
   */
  id: string;
  level: NodeLevel;
  name: string;
  /** File path for function/method/class/file; directory path for module; "." for solution. */
  path: string;
  language?: Language;
  source?: SourceRef;
  /** function/method only. */
  signature?: string;
  rawParams?: Param[];
  returnType?: string;
  isAsync?: boolean;
  exported?: boolean;
  /** class only. */
  extends?: string;
  implements?: string[];
  parent?: string;
  children: string[];
  /** Resolved ids of functions/methods this node calls (function/method level). */
  calls: string[];
  calledBy: string[];
  /** file: ids of internal files imported. module: ids of modules depended on. */
  dependsOn: string[];
  /** file: external package/module names imported. */
  externalImports?: string[];
  /** Merkle hash of own content + children hashes + prompt version. */
  hash: string;
  doc: NodeDoc;
}

export interface ArchitectureComponent {
  name: string;
  /** module id this component maps to, if any. */
  moduleId?: string;
  role: string;
}

export interface SolutionDoc {
  techStack: string[];
  entryPoints: string[];
  /** Package manifests found (package.json, pom.xml, go.mod, ...). */
  manifests: string[];
  architecture: {
    overview: string;
    components: ArchitectureComponent[];
    dataFlow?: string;
    patterns: string[];
  };
  gettingStarted?: string;
  infrastructure?: InfraDoc;
  api?: ApiDoc;
}

export interface KnowledgeGraph {
  schemaVersion: string;
  generator: { name: "docagent"; version: string; promptVersion: string };
  generatedAt: string;
  repo: {
    name: string;
    /** Absolute local path the docs were generated from. */
    root: string;
    remoteUrl?: string;
    branch?: string;
    commit?: string;
  };
  llm?: { provider: string; model: string };
  stats: {
    files: number;
    modules: number;
    classes: number;
    functions: number;
    byLanguage: Partial<Record<Language, number>>;
    llmCalls: number;
    reusedFromCache: number;
  };
  rootId: "solution";
  nodes: Record<string, KnowledgeNode>;
  solution: SolutionDoc;
}
