import fsp from "node:fs/promises";
import path from "node:path";
import type { ApiDoc, InfraDoc, ParsedFile } from "../models/index.js";
import type { SolutionFacts } from "./prompts.js";

const MANIFEST_FILES = [
  "package.json", "pyproject.toml", "requirements.txt", "setup.py", "Pipfile",
  "pom.xml", "build.gradle", "build.gradle.kts", "settings.gradle",
  "go.mod", "Cargo.toml", "CMakeLists.txt", "Makefile", "Dockerfile", "docker-compose.yml",
  "Config", // package manifest used by some internal build systems
];

const README_FILES = ["README.md", "README.rst", "README.txt", "README"];

/** Well-known framework/library names worth surfacing in the tech stack. */
const FRAMEWORK_HINTS: Record<string, string> = {
  react: "React", next: "Next.js", vue: "Vue", angular: "Angular", express: "Express", fastify: "Fastify",
  "@nestjs/core": "NestJS", "aws-cdk-lib": "AWS CDK", "@aws-sdk": "AWS SDK", django: "Django", flask: "Flask",
  fastapi: "FastAPI", "spring-boot": "Spring Boot", gin: "Gin", tokio: "Tokio", actix: "Actix",
  vitest: "Vitest", jest: "Jest", pytest: "pytest", junit: "JUnit",
};

/**
 * Collect deterministic, evidence-based facts about the repo for the
 * solution-level prompt. Nothing here involves the LLM.
 */
export async function collectSolutionFacts(
  repoRoot: string,
  parsedFiles: ParsedFile[],
  infra?: InfraDoc,
  api?: ApiDoc,
  name = path.basename(repoRoot),
): Promise<SolutionFacts> {
  const manifests: SolutionFacts["manifests"] = [];
  for (const name of MANIFEST_FILES) {
    const content = await readIfExists(path.join(repoRoot, name));
    if (content !== null) manifests.push({ path: name, excerpt: manifestExcerpt(name, content) });
  }

  let readme: string | undefined;
  for (const name of README_FILES) {
    const content = await readIfExists(path.join(repoRoot, name));
    if (content !== null) { readme = content; break; }
  }

  const languages = new Set(parsedFiles.map((f) => f.language));
  const LANGUAGE_NAMES: Record<string, string> = { typescript: "TypeScript", javascript: "JavaScript", python: "Python", java: "Java", kotlin: "Kotlin", go: "Go", rust: "Rust", c: "C", cpp: "C++", csharp: "C#" };
  const techStack: string[] = [...languages].sort().map((l) => LANGUAGE_NAMES[l] ?? l);
  const allDeps = manifests.map((m) => m.excerpt).join("\n").toLowerCase();
  for (const [hint, label] of Object.entries(FRAMEWORK_HINTS)) {
    // Match whole dependency names only ("gin" must not match "engines")
    const re = new RegExp(`(^|["'\\s/=])${hint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(["'\\s@/=:<>~^]|$)`, "m");
    if (re.test(allDeps) && !techStack.includes(label)) techStack.push(label);
  }

  return {
    name,
    techStack,
    entryPoints: detectEntryPoints(parsedFiles, manifests),
    readme,
    manifests,
    infraSummary: infra ? `${infra.resources.map((r) => `${r.type} (${r.name})`).join(", ")}${infra.pipelines.length ? `; CI/CD: ${infra.pipelines.map((p) => p.file).join(", ")}` : ""}` : undefined,
    apiSummary: api && api.endpoints.length ? `${api.endpoints.length} endpoints, e.g. ${api.endpoints.slice(0, 8).map((e) => `${e.method} ${e.path}`).join(", ")}` : undefined,
  };
}

function detectEntryPoints(parsedFiles: ParsedFile[], manifests: SolutionFacts["manifests"]): string[] {
  const found = new Set<string>();

  const pkg = manifests.find((m) => m.path === "package.json");
  if (pkg) {
    try {
      const json = JSON.parse(pkg.excerpt) as { main?: string; bin?: string | Record<string, string> };
      if (json.main) found.add(json.main);
      if (typeof json.bin === "string") found.add(json.bin);
      else if (json.bin) Object.values(json.bin).forEach((b) => found.add(b));
    } catch { /* excerpt may not be valid JSON */ }
  }

  for (const file of parsedFiles) {
    const base = path.basename(file.path).replace(/\.[^.]+$/, "").toLowerCase();
    const hasMain = file.functions.some((f) => f.name === "main") ||
      file.classes.some((c) => c.methods.some((m) => m.name === "main"));
    if (hasMain || ["main", "app", "server", "cli", "__main__", "program"].includes(base) ||
        (base === "index" && path.dirname(file.path).split("/").length <= 2)) {
      found.add(file.path);
    }
  }

  return [...found].slice(0, 10);
}

function manifestExcerpt(name: string, content: string): string {
  if (name === "package.json") {
    try {
      const pkg = JSON.parse(content) as Record<string, unknown>;
      const pick = ["name", "description", "main", "bin", "scripts", "dependencies", "devDependencies", "engines"];
      return JSON.stringify(Object.fromEntries(pick.filter((k) => k in pkg).map((k) => [k, pkg[k]])), null, 2);
    } catch {
      return content.slice(0, 2000);
    }
  }
  return content.slice(0, 2000);
}

async function readIfExists(p: string): Promise<string | null> {
  try {
    const stat = await fsp.stat(p);
    if (!stat.isFile() || stat.size > 512 * 1024) return null;
    return await fsp.readFile(p, "utf-8");
  } catch {
    return null;
  }
}
