import type { FileManifest, InfraDoc, InfraResource, PipelineDoc } from "../models/index.js";
import fsp from "node:fs/promises";
import path from "node:path";

export async function executeInfraPass(manifest: FileManifest): Promise<InfraDoc | undefined> {
  const iacFiles = manifest.files.filter((f) =>
    f.path.endsWith(".tf") ||
    f.path.includes("template.y") ||
    f.path.includes("cdk.json") ||
    f.path.includes("serverless.y") ||
    f.path.includes("Pulumi.y")
  );

  const pipelineFiles = manifest.files.filter((f) =>
    f.path.includes(".github/workflows/") ||
    f.path.includes(".gitlab-ci") ||
    f.path.includes("Jenkinsfile") ||
    f.path.includes(".circleci/") ||
    f.path.includes("buildspec")
  );

  if (iacFiles.length === 0 && pipelineFiles.length === 0) return undefined;

  const resources: InfraResource[] = [];
  for (const file of iacFiles.slice(0, 20)) {
    try {
      const content = await fsp.readFile(file.absolutePath, "utf-8");
      resources.push({
        type: detectFramework(file.path),
        name: path.basename(file.path),
        config: content.slice(0, 500),
      });
    } catch { /* skip unreadable */ }
  }

  const pipelines: PipelineDoc[] = [];
  for (const file of pipelineFiles.slice(0, 10)) {
    try {
      const content = await fsp.readFile(file.absolutePath, "utf-8");
      pipelines.push({
        file: file.path,
        trigger: extractTrigger(content),
        stages: extractStages(content),
      });
    } catch { /* skip */ }
  }

  return { resources, pipelines };
}

function detectFramework(filePath: string): string {
  if (filePath.endsWith(".tf")) return "Terraform";
  if (filePath.includes("cdk")) return "CDK";
  if (filePath.includes("serverless")) return "Serverless";
  if (filePath.includes("Pulumi")) return "Pulumi";
  return "CloudFormation";
}

function extractTrigger(content: string): string {
  const match = content.match(/on:\s*\n\s+(\w+)/);
  if (match) return match[1] ?? "unknown";
  const triggerMatch = content.match(/trigger[s]?:\s*(.+)/i);
  return triggerMatch?.[1]?.trim() ?? "unknown";
}

function extractStages(content: string): string[] {
  const stages: string[] = [];
  const jobMatch = content.matchAll(/^\s{2}(\w[\w-]*):/gm);
  for (const m of jobMatch) {
    if (m[1] && !["on", "name", "env", "permissions", "defaults"].includes(m[1])) {
      stages.push(m[1]);
    }
  }
  return stages.slice(0, 20);
}
