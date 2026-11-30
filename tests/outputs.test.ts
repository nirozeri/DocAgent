import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { parse as yamlParse } from "yaml";
import {
  writeOutputs,
  renderLlmsTxt,
  renderLlmsFullTxt,
  renderAgentsMd,
  toDocumentationModel,
  loadPreviousGraph,
  buildMarkdownPages,
  KNOWLEDGE_JSON_SCHEMA,
} from "../src/outputs/index.js";
import { ALL_OUTPUT_FORMATS } from "../src/models/index.js";
import { createSampleGraph } from "./helpers/sample-graph.js";

describe("Outputs", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-outputs-"));
  });

  afterEach(async () => {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  });

  describe("knowledge.json", () => {
    it("round-trips through loadPreviousGraph", async () => {
      const graph = createSampleGraph();
      const written = await writeOutputs(graph, tmpDir, ["knowledge"]);
      expect(written).toContain(path.resolve(tmpDir, "knowledge.json"));
      expect(written).toContain(path.resolve(tmpDir, "knowledge.schema.json"));
      const loaded = await loadPreviousGraph(tmpDir);
      expect(loaded).toEqual(graph);
    });

    it("writes a draft 2020-12 JSON schema", async () => {
      await writeOutputs(createSampleGraph(), tmpDir, ["knowledge"]);
      const schema = JSON.parse(await fsp.readFile(path.join(tmpDir, "knowledge.schema.json"), "utf-8"));
      expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
      expect(schema).toEqual(JSON.parse(JSON.stringify(KNOWLEDGE_JSON_SCHEMA)));
      expect(schema.$defs.node.required).toContain("hash");
    });

    it("returns null when missing, invalid, or schema mismatched", async () => {
      expect(await loadPreviousGraph(tmpDir)).toBeNull();
      await fsp.writeFile(path.join(tmpDir, "knowledge.json"), "{not json", "utf-8");
      expect(await loadPreviousGraph(tmpDir)).toBeNull();
      const graph = { ...createSampleGraph(), schemaVersion: "0.1" };
      await fsp.writeFile(path.join(tmpDir, "knowledge.json"), JSON.stringify(graph), "utf-8");
      expect(await loadPreviousGraph(tmpDir)).toBeNull();
    });
  });

  describe("llms.txt", () => {
    it("follows the llmstxt.org structure", () => {
      const txt = renderLlmsTxt(createSampleGraph());
      const lines = txt.split("\n");
      expect(lines[0]).toBe("# sample-app");
      expect(lines[2]).toBe("> Sample app that answers questions with an LLM.");
      // Only one H1, all other headings are H2
      expect(lines.filter((l) => l.startsWith("# "))).toHaveLength(1);
      expect(lines.filter((l) => /^#{3,} /.test(l))).toHaveLength(0);
      expect(txt).toContain("## Modules");
      expect(txt).toContain("- [src/llm](markdown/modules/src/llm.md): LLM client | wrapper.");
      expect(txt).toContain("- [sample-app (root)](markdown/modules/_root.md): Repository root.");
      expect(txt).toContain("## Entry points");
      expect(txt).toContain("- [src/index.ts](markdown/files/src/index.ts.md): CLI entry point.");
      // Optional section is last
      const h2s = lines.filter((l) => l.startsWith("## "));
      expect(h2s[h2s.length - 1]).toBe("## Optional");
      // Every list item in sections is a link list entry
      const sectionStart = lines.findIndex((l) => l.startsWith("## "));
      for (const l of lines.slice(sectionStart)) {
        if (l.startsWith("- ")) expect(l).toMatch(/^- \[[^\]]+\]\([^)]+\)(: .*)?$/);
      }
    });

    it("llms-full.txt flattens the hierarchy top-down", () => {
      const full = renderLlmsFullTxt(createSampleGraph());
      const order = [
        "# sample-app",
        "## Architecture",
        "## Module sample-app (root)",
        "### File setup.py",
        "## Module src",
        "### File src/index.ts",
        "## Module src/llm",
        "### File src/llm/client.ts",
        "#### Class LlmClient extends BaseClient implements Client (src/llm/client.ts:3-38)",
      ];
      let last = -1;
      for (const marker of order) {
        const idx = full.indexOf(marker);
        expect(idx, marker).toBeGreaterThan(last);
        last = idx;
      }
      expect(full).toContain("- `async infer(prompt: string): Promise<string>` (L10-30): Returns the model completion for a prompt.");
      expect(full).toContain("Calls: LlmClient.infer, helper");
      expect(full).toContain("Throws: Error when no question is given");
      expect(full).not.toMatch(/\n{3,}/);
    });
  });

  describe("AGENTS.md", () => {
    it("contains the agents.md sections", () => {
      const md = renderAgentsMd(createSampleGraph());
      for (const section of ["## Project overview", "## Architecture", "## Directory map", "## Entry points", "## Build, run & test", "## Key concepts", "## Where to find more"]) {
        expect(md).toContain(section);
      }
      expect(md).toContain("Run `npm install` then `npm start`.");
      expect(md).toContain("| `src/llm` | LLM client \\| wrapper. |");
      expect(md).toContain("knowledge.json");
      expect(md).toContain("llms-full.txt");
      // Concepts are de-duplicated across levels
      expect(md.match(/^- Prompt$/gm)).toHaveLength(1);
    });

    it("never invents build commands", () => {
      const graph = createSampleGraph();
      delete graph.solution.gettingStarted;
      const md = renderAgentsMd(graph);
      expect(md).toContain("could not be determined");
    });

    it("truncates long lists for large repos", () => {
      const graph = createSampleGraph();
      const root = graph.nodes["module:."]!;
      for (let i = 0; i < 100; i++) {
        const id = `module:pkg${String(i).padStart(3, "0")}`;
        graph.nodes[id] = { id, level: "module", name: `pkg${i}`, path: `pkg${String(i).padStart(3, "0")}`, parent: root.id, children: [], calls: [], calledBy: [], dependsOn: [], hash: id, doc: { summary: "x", generatedBy: "template" } };
        root.children.push(id);
      }
      const md = renderAgentsMd(graph);
      expect(md).toMatch(/more modules/);
      expect(md.split("\n").length).toBeLessThan(300);
    });
  });

  describe("Markdown tree", () => {
    it("writes pages for every level plus mkdocs.yml", async () => {
      await writeOutputs(createSampleGraph(), tmpDir, ["markdown"]);
      const md = path.join(tmpDir, "markdown");
      for (const rel of ["index.md", "modules/_root.md", "modules/src.md", "modules/src/llm.md", "files/src/index.ts.md", "files/src/llm/client.ts.md", "files/setup.py.md"]) {
        await expect(fsp.access(path.join(md, rel))).resolves.toBeUndefined();
      }

      const index = await fsp.readFile(path.join(md, "index.md"), "utf-8");
      expect(index).toContain("# sample-app");
      expect(index).toContain("```mermaid");
      expect(index).toContain("[`src/index.ts`](files/src/index.ts.md)");
      expect(index).toContain("## Infrastructure");
      expect(index).toContain("## API");

      const yml = yamlParse(await fsp.readFile(path.join(tmpDir, "mkdocs.yml"), "utf-8"));
      expect(yml.site_name).toBe("sample-app");
      expect(yml.docs_dir).toBe("markdown");
      expect(yml.nav[0]).toEqual({ Overview: "index.md" });
      const flat = JSON.stringify(yml.nav);
      for (const page of ["modules/src/llm.md", "files/src/llm/client.ts.md", "files/setup.py.md"]) expect(flat).toContain(page);
    });

    it("renders breadcrumbs and bidirectional links on file pages", () => {
      const pages = buildMarkdownPages(createSampleGraph());
      const client = pages.get("files/src/llm/client.ts.md")!;
      expect(client.split("\n")[0]).toBe("[Solution](../../../index.md) › [root](../../../modules/_root.md) › [src](../../../modules/src.md) › [llm](../../../modules/src/llm.md) › client.ts");
      expect(client).toContain('<a id="method-llmclient-infer"></a>');
      expect(client).toContain("**Called by:** [`main`](../index.ts.md#function-main)");
      expect(client).toContain("**Imported by:** [`src/index.ts`](../index.ts.md)");
      expect(client).toContain("**Extends:** `BaseClient`");

      const index = pages.get("files/src/index.ts.md")!;
      expect(index).toContain("**Calls:** [`helper`](#function-helper), [`LlmClient.infer`](llm/client.ts.md#method-llmclient-infer)");
      expect(index).toContain("| `argv` | `string[]` | Command-line arguments. |");
      expect(index).toContain("**Throws:** Error when no question is given");
      expect(index).toContain("**Source:** `src/index.ts:5-20`");

      const mod = pages.get("modules/src.md")!;
      expect(mod).toContain("## Submodules");
      expect(mod).toContain("**Depends on:** [`src/llm`](src/llm.md)");
      expect(pages.get("modules/src/llm.md")).toContain("**Used by:** [`src`](../src.md)");
      expect(pages.get("modules/src/llm.md")).toContain("\nLLM client | wrapper.\n");
    });

    it("is deterministic and contains no timestamps", () => {
      const a = buildMarkdownPages(createSampleGraph());
      const g = createSampleGraph();
      g.generatedAt = "2030-05-05T00:00:00.000Z";
      const b = buildMarkdownPages(g);
      expect([...a.entries()]).toEqual([...b.entries()]);
      expect(renderLlmsTxt(createSampleGraph())).toBe(renderLlmsTxt(g));
      expect(renderAgentsMd(createSampleGraph())).toBe(renderAgentsMd(g));
      for (const content of a.values()) expect(content).not.toContain("2026-01-01");
    });
  });

  describe("HTML", () => {
    it("adapts the graph to the legacy model", () => {
      const model = toDocumentationModel(createSampleGraph());
      expect(model.projectOverview?.name).toBe("sample-app");
      expect(model.fileDocs.map((f) => f.path)).toEqual(["setup.py", "src/index.ts", "src/llm/client.ts"]);
      const main = model.fileDocs[1]!.functions.find((f) => f.name === "main")!;
      expect(main.signature).toBe("async main(argv: string[]): Promise<void>");
      expect(main.description).toContain("argv: Command-line arguments.");
      expect(model.fileDocs[2]!.classes[0]!.methods[0]!.name).toBe("infer");
      expect(model.dependencyGraph).toEqual([{ from: "src", to: "src/llm" }]);
      expect(model.apiDoc?.endpoints).toHaveLength(1);
    });

    it("generates the HTML site", async () => {
      const written = await writeOutputs(createSampleGraph(), tmpDir, ["html"]);
      const indexHtml = await fsp.readFile(path.join(tmpDir, "html", "index.html"), "utf-8");
      expect(indexHtml).toContain("sample-app");
      expect(indexHtml).toContain("mermaid");
      const filePage = await fsp.readFile(path.join(tmpDir, "html", "files", "src", "index.html"), "utf-8");
      expect(filePage).toContain("async main(argv: string[]): Promise&lt;void&gt;");
      expect(filePage).toContain("Runs the CLI.");
      expect(written).toContain(path.resolve(tmpDir, "html", "search-index.json"));
      expect(await fsp.readFile(path.join(tmpDir, "html", "architecture.html"), "utf-8")).toContain("A CLI layer on top of an LLM client.");
    });
  });

  it("writes all formats and only the requested ones", async () => {
    const written = await writeOutputs(createSampleGraph(), tmpDir, ALL_OUTPUT_FORMATS);
    for (const name of ["knowledge.json", "llms.txt", "llms-full.txt", "AGENTS.md", "mkdocs.yml", "markdown/index.md", "html/index.html"]) {
      expect(written).toContain(path.resolve(tmpDir, name));
    }

    const other = await fsp.mkdtemp(path.join(os.tmpdir(), "docagent-outputs-only-"));
    try {
      await writeOutputs(createSampleGraph(), other, ["agents-md"]);
      expect((await fsp.readdir(other)).sort()).toEqual(["AGENTS.md"]);
    } finally {
      await fsp.rm(other, { recursive: true, force: true });
    }
  });
});
