import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { KnowledgeGraph, KnowledgeNode } from "../models/index.js";
import type { LLMProvider } from "../llm/index.js";
import type { SolutionFacts } from "../knowledge/prompts.js";
import { code, moduleLabel, modulesTopDown, oneLine } from "./graph-utils.js";

/**
 * A README *draft*, written from the docs DocAgent just produced: what the
 * project is, how to run it, how it's organised, where the docs are. It is saved
 * as README.draft.md for a person to edit — the project's README is never
 * changed here. With an AI the draft reads like a real README (and keeps what
 * the existing README says); without one it's a template from the same facts.
 */

export const README_DRAFT = "README.draft.md";

const SYSTEM = `You write README files for software projects.
Rules:
- Use ONLY the facts given. Never invent commands, URLs, badges, licences, features or configuration.
- Keep correct information from the existing README; replace what the facts show is outdated.
- If something a README needs isn't in the facts (e.g. how to run tests), write a line starting with "TODO:" saying what to add.
- Write GitHub-flavoured Markdown. Start with "# <project name>". No preamble, no closing remarks.`;

export function readmePrompt(graph: KnowledgeGraph, facts: SolutionFacts): string {
  const sol = graph.solution;
  const root = graph.nodes[graph.rootId];
  const modules = modulesTopDown(graph).filter((m) => m.id !== "module:.").slice(0, 14);
  return [
    `Write a README for this project.`,
    `Project: ${graph.repo.name}${graph.repo.remoteUrl ? ` (${graph.repo.remoteUrl})` : ""}`,
    root?.doc.summary ? `What it is: ${oneLine(root.doc.summary)}` : "",
    root?.doc.details ? `More detail: ${oneLine(root.doc.details)}` : "",
    sol.architecture.overview ? `Architecture: ${oneLine(sol.architecture.overview)}` : "",
    sol.architecture.components.length ? `Main components: ${sol.architecture.components.map((c) => `${c.name} — ${oneLine(c.role)}`).join("; ")}` : "",
    sol.techStack.length ? `Tech stack: ${sol.techStack.join(", ")}` : "",
    sol.entryPoints.length ? `Entry points: ${sol.entryPoints.join(", ")}` : "",
    sol.gettingStarted ? `How to build/run (from the code and manifests): ${oneLine(sol.gettingStarted)}` : "How to build/run: not determined from the code.",
    modules.length ? `Folders:\n${modules.map((m) => `- ${moduleLabel(graph, m)}: ${oneLine(m.doc.summary)}`).join("\n")}` : "",
    facts.manifests.length ? `Manifests:\n${facts.manifests.slice(0, 3).map((m) => `--- ${m.path}\n${m.excerpt.slice(0, 1500)}`).join("\n")}` : "",
    facts.readme ? `Existing README (keep what is still right):\n"""\n${facts.readme.slice(0, 6000)}\n"""` : "There is no README yet.",
    `The project also has DocAgent docs: AGENTS.md (for coding assistants), llms.txt / llms-full.txt (for chat assistants) and a docs website. Mention them briefly in a "Documentation" section.`,
    `Sections, in this order (skip one only if there is nothing true to say): short description, Features or What it does, Getting started (install / run, only real commands), Usage, Project structure, Documentation, Contributing (TODO if unknown).`,
  ].filter(Boolean).join("\n\n");
}

/** The template draft: the same facts, no AI. */
export function renderReadmeTemplate(graph: KnowledgeGraph): string {
  const sol = graph.solution;
  const root = graph.nodes[graph.rootId];
  const modules = modulesTopDown(graph).filter((m) => m.id !== "module:.").slice(0, 14);
  const out = [`# ${oneLine(graph.repo.name)}`, ""];
  out.push(oneLine(root?.doc.summary) || "TODO: one or two sentences on what this project is and who it's for.", "");
  if (root?.doc.details) out.push(root.doc.details.trim(), "");
  if (sol.architecture.components.length) {
    out.push("## What it does", "");
    for (const c of sol.architecture.components.slice(0, 8)) out.push(`- **${oneLine(c.name)}** — ${oneLine(c.role)}`);
    out.push("");
  }
  out.push("## Getting started", "");
  out.push(sol.gettingStarted?.trim() || "TODO: how to install, configure and run the project.", "");
  if (sol.entryPoints.length) out.push(`Entry points: ${sol.entryPoints.map(code).join(", ")}`, "");
  if (sol.techStack.length) out.push(`Built with: ${sol.techStack.join(", ")}.`, "");
  if (modules.length) {
    out.push("## Project structure", "", "| Folder | What's in it |", "|---|---|");
    for (const m of modules) out.push(`| ${code(moduleLabel(graph, m))} | ${oneLine(m.doc.summary).replace(/\|/g, "\\|")} |`);
    out.push("");
  }
  out.push("## Documentation", "");
  out.push("- `AGENTS.md` — for AI coding assistants (Claude Code, Copilot, Cursor)");
  out.push("- `llms.txt` / `llms-full.txt` — the whole project in one file for chat assistants");
  out.push("- The DocAgent website — every folder, file and function explained", "");
  out.push("## Contributing", "", "TODO: how to set up a development environment, run the tests and propose changes.", "");
  return out.join("\n");
}

export interface ReadmeDraftResult {
  file: string;
  by: "ai" | "template" | "reused";
}

/**
 * Write README.draft.md into the run folder. Reuses the previous run's draft when
 * the project's overview hasn't changed, so automatic runs don't redraft every commit.
 */
export async function writeReadmeDraft(
  graph: KnowledgeGraph,
  facts: SolutionFacts,
  outputDir: string,
  opts: { llm?: LLMProvider; previous?: KnowledgeGraph | null; previousDir?: string },
): Promise<ReadmeDraftResult> {
  const file = path.join(outputDir, README_DRAFT);
  const root = graph.nodes[graph.rootId];
  const prevRoot = opts.previous?.nodes[opts.previous.rootId];
  const prevFile = opts.previousDir ? path.join(opts.previousDir, README_DRAFT) : "";
  if (root && prevRoot && root.hash === prevRoot.hash && prevFile && fs.existsSync(prevFile)) {
    if (prevFile !== file) await fsp.copyFile(prevFile, file);
    return { file, by: "reused" };
  }
  let body: string | null = null;
  if (opts.llm && opts.llm.name !== "none") {
    const raw = await opts.llm.infer(readmePrompt(graph, facts), { system: SYSTEM, maxTokens: 3000 }).catch(() => "");
    body = cleanDraft(raw);
  }
  const header = `<!-- Draft written by DocAgent${graph.repo.commit ? ` from commit ${graph.repo.commit.slice(0, 7)}` : ""}. Review and edit it, then save it as README.md. -->\n\n`;
  await fsp.writeFile(file, header + (body ?? renderReadmeTemplate(graph)) + "\n", "utf-8");
  return { file, by: body ? "ai" : "template" };
}

/** Accept the AI's Markdown only when it looks like a README. */
export function cleanDraft(raw: string): string | null {
  let text = raw.trim().replace(/^```(?:markdown|md)?\s*\n/i, "").replace(/\n```\s*$/, "").trim();
  const h1 = text.search(/^# \S/m);
  if (h1 < 0) return null;
  text = text.slice(h1);
  return text.length >= 200 ? text : null;
}

export type { KnowledgeNode };
