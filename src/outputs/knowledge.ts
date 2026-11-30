import fsp from "node:fs/promises";
import path from "node:path";
import { KNOWLEDGE_SCHEMA_VERSION, type KnowledgeGraph } from "../models/index.js";

export const KNOWLEDGE_FILE = "knowledge.json";
export const KNOWLEDGE_SCHEMA_FILE = "knowledge.schema.json";

export async function writeKnowledge(graph: KnowledgeGraph, outputDir: string): Promise<string[]> {
  const graphPath = path.join(outputDir, KNOWLEDGE_FILE);
  const schemaPath = path.join(outputDir, KNOWLEDGE_SCHEMA_FILE);
  await fsp.writeFile(graphPath, JSON.stringify(graph, null, 2) + "\n", "utf-8");
  await fsp.writeFile(schemaPath, JSON.stringify(KNOWLEDGE_JSON_SCHEMA, null, 2) + "\n", "utf-8");
  return [path.resolve(graphPath), path.resolve(schemaPath)];
}

/** Load a previous run's graph; null if missing, unreadable, or written by an incompatible schema. */
export async function loadPreviousGraph(outputDir: string): Promise<KnowledgeGraph | null> {
  let raw: string;
  try {
    raw = await fsp.readFile(path.join(outputDir, KNOWLEDGE_FILE), "utf-8");
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as Partial<KnowledgeGraph>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.schemaVersion !== KNOWLEDGE_SCHEMA_VERSION ||
      typeof parsed.nodes !== "object" ||
      parsed.nodes === null ||
      parsed.rootId !== "solution"
    ) {
      return null;
    }
    return parsed as KnowledgeGraph;
  } catch {
    return null;
  }
}

// ─── JSON Schema (draft 2020-12) for knowledge.json ─────────────────────────

const stringArray = { type: "array", items: { type: "string" } };

export const KNOWLEDGE_JSON_SCHEMA = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://docagent.dev/schemas/knowledge-1.0.json",
  title: "DocAgent Knowledge Graph",
  description:
    "Multi-level, bottom-up documentation of a codebase (function/method → class → file → module → solution) for AI consumption.",
  type: "object",
  required: ["schemaVersion", "generator", "generatedAt", "repo", "stats", "rootId", "nodes", "solution"],
  properties: {
    schemaVersion: { const: KNOWLEDGE_SCHEMA_VERSION },
    generator: {
      type: "object",
      required: ["name", "version", "promptVersion"],
      properties: {
        name: { const: "docagent" },
        version: { type: "string" },
        promptVersion: { type: "string" },
      },
    },
    generatedAt: { type: "string", format: "date-time" },
    repo: {
      type: "object",
      required: ["name", "root"],
      properties: {
        name: { type: "string" },
        root: { type: "string", description: "Absolute local path the docs were generated from." },
        remoteUrl: { type: "string" },
        branch: { type: "string" },
        commit: { type: "string" },
      },
    },
    llm: {
      type: "object",
      required: ["provider", "model"],
      properties: { provider: { type: "string" }, model: { type: "string" } },
    },
    stats: {
      type: "object",
      required: ["files", "modules", "classes", "functions", "byLanguage", "llmCalls", "reusedFromCache"],
      properties: {
        files: { type: "integer", minimum: 0 },
        modules: { type: "integer", minimum: 0 },
        classes: { type: "integer", minimum: 0 },
        functions: { type: "integer", minimum: 0 },
        byLanguage: { type: "object", additionalProperties: { type: "integer", minimum: 0 } },
        llmCalls: { type: "integer", minimum: 0 },
        reusedFromCache: { type: "integer", minimum: 0 },
      },
    },
    rootId: { const: "solution" },
    nodes: {
      type: "object",
      description: "All nodes keyed by id.",
      additionalProperties: { $ref: "#/$defs/node" },
    },
    solution: { $ref: "#/$defs/solutionDoc" },
  },
  $defs: {
    level: { enum: ["function", "method", "class", "file", "module", "solution"] },
    sourceRef: {
      type: "object",
      required: ["path", "startLine", "endLine"],
      properties: {
        path: { type: "string" },
        startLine: { type: "integer", minimum: 1 },
        endLine: { type: "integer", minimum: 1 },
      },
    },
    param: {
      type: "object",
      required: ["name", "type", "optional"],
      properties: { name: { type: "string" }, type: { type: "string" }, optional: { type: "boolean" } },
    },
    paramDoc: {
      type: "object",
      required: ["name", "type", "description"],
      properties: { name: { type: "string" }, type: { type: "string" }, description: { type: "string" } },
    },
    nodeDoc: {
      type: "object",
      required: ["summary", "generatedBy"],
      properties: {
        summary: { type: "string" },
        details: { type: "string" },
        params: { type: "array", items: { $ref: "#/$defs/paramDoc" } },
        returns: { type: "string" },
        throws: stringArray,
        sideEffects: stringArray,
        responsibilities: stringArray,
        keyConcepts: stringArray,
        generatedBy: { enum: ["llm", "existing-comment", "template"] },
      },
    },
    node: {
      type: "object",
      required: ["id", "level", "name", "path", "children", "calls", "calledBy", "dependsOn", "hash", "doc"],
      properties: {
        id: {
          type: "string",
          description:
            'function:<path>#<name> | method:<path>#<Class>.<name> | class:<path>#<Class> | file:<path> | module:<dir> | "solution"',
        },
        level: { $ref: "#/$defs/level" },
        name: { type: "string" },
        path: { type: "string" },
        language: { type: "string" },
        source: { $ref: "#/$defs/sourceRef" },
        signature: { type: "string" },
        rawParams: { type: "array", items: { $ref: "#/$defs/param" } },
        returnType: { type: "string" },
        isAsync: { type: "boolean" },
        exported: { type: "boolean" },
        extends: { type: "string" },
        implements: stringArray,
        parent: { type: "string" },
        children: { ...stringArray, description: "Child node ids." },
        calls: { ...stringArray, description: "Ids of functions/methods this node calls." },
        calledBy: stringArray,
        dependsOn: { ...stringArray, description: "file: internal file ids imported; module: module ids depended on." },
        externalImports: stringArray,
        hash: { type: "string", description: "Merkle hash of own content + children hashes + prompt version." },
        doc: { $ref: "#/$defs/nodeDoc" },
      },
    },
    infraDoc: {
      type: "object",
      required: ["resources", "pipelines"],
      properties: {
        resources: {
          type: "array",
          items: {
            type: "object",
            required: ["type", "name", "config"],
            properties: { type: { type: "string" }, name: { type: "string" }, config: { type: "string" } },
          },
        },
        pipelines: {
          type: "array",
          items: {
            type: "object",
            required: ["file", "trigger", "stages"],
            properties: { file: { type: "string" }, trigger: { type: "string" }, stages: stringArray },
          },
        },
      },
    },
    apiDoc: {
      type: "object",
      required: ["endpoints"],
      properties: {
        endpoints: {
          type: "array",
          items: {
            type: "object",
            required: ["method", "path", "description", "params"],
            properties: {
              method: { type: "string" },
              path: { type: "string" },
              description: { type: "string" },
              params: stringArray,
              requestBody: { type: "string" },
              responseBody: { type: "string" },
              example: { type: "string" },
            },
          },
        },
      },
    },
    solutionDoc: {
      type: "object",
      required: ["techStack", "entryPoints", "manifests", "architecture"],
      properties: {
        techStack: stringArray,
        entryPoints: stringArray,
        manifests: stringArray,
        architecture: {
          type: "object",
          required: ["overview", "components", "patterns"],
          properties: {
            overview: { type: "string" },
            components: {
              type: "array",
              items: {
                type: "object",
                required: ["name", "role"],
                properties: { name: { type: "string" }, moduleId: { type: "string" }, role: { type: "string" } },
              },
            },
            dataFlow: { type: "string" },
            patterns: stringArray,
          },
        },
        gettingStarted: { type: "string" },
        infrastructure: { $ref: "#/$defs/infraDoc" },
        api: { $ref: "#/$defs/apiDoc" },
      },
    },
  },
} as const;
