// ─── Documentation Model Types ───────────────────────────────────────────────

import type { Language, Param } from "./parser-types.js";

export interface DocumentationModel {
  projectOverview?: ProjectOverview;
  fileDocs: CodeLevelDoc[];
  modules: ModuleSummary[];
  dependencyGraph: DependencyEdge[];
  infrastructure?: InfraDoc;
  architecture?: ArchitectureDoc;
  apiDoc?: ApiDoc;
}

export interface CodeLevelDoc {
  path: string;
  language: Language;
  summary: string;
  functions: FunctionDoc[];
  classes: ClassDoc[];
}

export interface FunctionDoc {
  name: string;
  signature: string;
  description: string;
  params: Param[];
  returnType: string;
  calledBy?: string[];
}

export interface ClassDoc {
  name: string;
  description: string;
  methods: FunctionDoc[];
  properties: Param[];
}

export interface ModuleSummary {
  path: string;
  name: string;
  description: string;
  files: string[];
  dependencies: string[];
}

export interface ProjectOverview {
  name: string;
  description: string;
  techStack: string[];
  entryPoints: string[];
  moduleCount: number;
  fileCount: number;
}

export interface DependencyEdge {
  from: string;
  to: string;
}

export interface InfraDoc {
  resources: InfraResource[];
  pipelines: PipelineDoc[];
}

export interface InfraResource {
  type: string;
  name: string;
  config: string;
}

export interface PipelineDoc {
  file: string;
  trigger: string;
  stages: string[];
}

export interface ArchitectureDoc {
  patterns: string[];
  decisions: DecisionDoc[];
  components: string[];
}

export interface DecisionDoc {
  title: string;
  context: string;
  decision: string;
  rationale: string;
  inferred: boolean;
}

export interface ApiDoc {
  endpoints: ApiEndpoint[];
}

export interface ApiEndpoint {
  method: string;
  path: string;
  description: string;
  params: string[];
  requestBody?: string;
  responseBody?: string;
  example?: string;
}
