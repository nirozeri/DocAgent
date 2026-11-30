import fsp from "node:fs/promises";
import path from "node:path";
import type { KnowledgeGraph, OutputFormat } from "../models/index.js";
import type { RunLog } from "../reporters/run-log-collector.js";
import { toDocumentationModel } from "./adapter.js";
import { renderAgentsMd } from "./agents-md.js";
import { renderHtml } from "./html.js";
import { writeKnowledge } from "./knowledge.js";
import { renderLlmsFullTxt, renderLlmsTxt } from "./llms-txt.js";
import { renderMarkdown } from "./markdown.js";

export { toDocumentationModel } from "./adapter.js";
export { renderAgentsMd } from "./agents-md.js";
export { loadPreviousGraph, KNOWLEDGE_JSON_SCHEMA, KNOWLEDGE_FILE } from "./knowledge.js";
export { renderLlmsTxt, renderLlmsFullTxt } from "./llms-txt.js";
export { buildMarkdownPages, renderMkdocsYml } from "./markdown.js";

/** Write every requested output format into outputDir. Returns absolute paths of all files written. */
export async function writeOutputs(
  graph: KnowledgeGraph,
  outputDir: string,
  formats: OutputFormat[],
  runLog?: RunLog,
): Promise<string[]> {
  await fsp.mkdir(outputDir, { recursive: true });
  const written: string[] = [];
  const wanted = new Set(formats);

  const writeText = async (name: string, content: string) => {
    const full = path.join(outputDir, name);
    await fsp.writeFile(full, content, "utf-8");
    written.push(path.resolve(full));
  };

  if (wanted.has("knowledge")) written.push(...(await writeKnowledge(graph, outputDir)));
  if (wanted.has("llms-txt")) {
    await writeText("llms.txt", renderLlmsTxt(graph));
    await writeText("llms-full.txt", renderLlmsFullTxt(graph));
  }
  if (wanted.has("agents-md")) await writeText("AGENTS.md", renderAgentsMd(graph));
  if (wanted.has("markdown")) written.push(...(await renderMarkdown(graph, outputDir)));
  if (wanted.has("html")) written.push(...(await renderHtml(toDocumentationModel(graph), outputDir, runLog)));

  return written;
}
