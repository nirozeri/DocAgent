import { describe, it, expect } from "vitest";
import { buildSkeleton } from "../src/knowledge/builder.js";
import { parseResponse } from "../src/knowledge/prompts.js";
import { callOrderWaves } from "../src/knowledge/summarizer.js";
import type { ParsedFile, ParsedFunction } from "../src/models/index.js";

function fn(name: string, calls: string[] = [], startLine = 1): ParsedFunction {
  return { name, params: [], returnType: "void", startLine, endLine: startLine + 2, body: "", comments: [], isAsync: false, isExported: true, calls };
}

function file(p: string, language: ParsedFile["language"], opts: Partial<ParsedFile> = {}): ParsedFile {
  return { path: p, language, functions: [], classes: [], imports: [], exports: [], comments: [], ...opts };
}

describe("buildSkeleton", () => {
  const files = [
    file("src/a/one.ts", "typescript", { functions: [fn("run", ["helper", "log"])], imports: [{ source: "../b/two", names: ["helper"], isDefault: false }, { source: "chalk", names: [], isDefault: true }] }),
    file("src/b/two.ts", "typescript", { functions: [fn("helper", ["log"])] }),
    file("src/b/three.ts", "typescript", { functions: [fn("log")] }),
    file("app/pkg/mod.py", "python", { imports: [{ source: ".util", names: ["x"], isDefault: false }] }),
    file("app/pkg/util.py", "python"),
    file("README.ts", "typescript"),
  ];
  const sources = new Map(files.map((f) => [f.path, "line\nline\nline"]));
  const { nodes, topLevel } = buildSkeleton(files, sources);

  it("creates nested modules with files and sub-modules", () => {
    expect(topLevel).toEqual(["module:app", "module:src", "file:README.ts"]);
    expect(nodes["module:src"]!.children).toEqual(["module:src/a", "module:src/b"]);
    expect(nodes["module:src/b"]!.children).toEqual(["file:src/b/three.ts", "file:src/b/two.ts"]);
  });

  it("resolves calls to unique targets and back-links calledBy", () => {
    expect(nodes["function:src/a/one.ts#run"]!.calls).toEqual(["function:src/b/three.ts#log", "function:src/b/two.ts#helper"]);
    expect(nodes["function:src/b/three.ts#log"]!.calledBy).toEqual(["function:src/a/one.ts#run", "function:src/b/two.ts#helper"]);
  });

  it("resolves relative imports (TS and Python) and aggregates module dependencies", () => {
    expect(nodes["file:src/a/one.ts"]!.dependsOn).toEqual(["file:src/b/two.ts"]);
    expect(nodes["file:src/a/one.ts"]!.externalImports).toEqual(["chalk"]);
    expect(nodes["file:app/pkg/mod.py"]!.dependsOn).toEqual(["file:app/pkg/util.py"]);
    expect(nodes["module:src/a"]!.dependsOn).toEqual(["module:src/b"]);
  });

  it("changes hashes up the tree when a function body changes", () => {
    const changed = new Map(sources);
    changed.set("src/b/three.ts", "line\nCHANGED\nline");
    const again = buildSkeleton(files, changed).nodes;
    for (const id of ["function:src/b/three.ts#log", "file:src/b/three.ts", "module:src/b", "module:src"]) {
      expect(again[id]!.hash, id).not.toBe(nodes[id]!.hash);
    }
    // Callers are redone too: their prompt includes the callee's summary.
    expect(again["function:src/a/one.ts#run"]!.hash).not.toBe(nodes["function:src/a/one.ts#run"]!.hash);
    expect(again["module:app"]!.hash).toBe(nodes["module:app"]!.hash);
    expect(again["file:app/pkg/util.py"]!.hash).toBe(nodes["file:app/pkg/util.py"]!.hash);
  });
});

describe("callOrderWaves", () => {
  it("orders callees before callers and breaks cycles", () => {
    const n = (id: string, calls: string[]) => ({ id, calls }) as never;
    const waves = callOrderWaves([n("a", ["b"]), n("b", ["c"]), n("c", []), n("x", ["y"]), n("y", ["x"])]);
    const order = waves.flat().map((w: { id: string }) => w.id);
    expect(order.indexOf("c")).toBeLessThan(order.indexOf("b"));
    expect(order.indexOf("b")).toBeLessThan(order.indexOf("a"));
    expect(order).toHaveLength(5);
  });
});

describe("parseResponse", () => {
  it("parses tagged fields, repeated tags and continuation lines", () => {
    const res = parseResponse([
      "SUMMARY: Loads the config.",
      "DETAILS: Reads YAML",
      "and merges CLI flags.",
      "PARAM path: Folder to search.",
      "PARAM bogus: not a real param",
      "RETURNS: The resolved config.",
      "THROWS: Error when the folder is missing.",
      "SIDE_EFFECT: none",
    ].join("\n"), ["path"])!;
    expect(res.doc.summary).toBe("Loads the config.");
    expect(res.doc.details).toBe("Reads YAML and merges CLI flags.");
    expect(res.doc.params).toEqual([{ name: "path", type: "", description: "Folder to search." }]);
    expect(res.doc.throws).toEqual(["Error when the folder is missing."]);
    expect(res.doc.sideEffects).toBeUndefined();
    expect(res.doc.generatedBy).toBe("llm");
  });

  it("tolerates markdown decoration from small models", () => {
    const res = parseResponse("**SUMMARY:** Starts the app.\n- **RESPONSIBILITY**: lifecycle")!;
    expect(res.doc.summary).toBe("Starts the app.");
    expect(res.doc.responsibilities).toEqual(["lifecycle"]);
  });

  it("parses solution-level tags", () => {
    const res = parseResponse("SUMMARY: A CLI.\nCOMPONENT llm: Talks to AI providers.\nPATTERN: Strategy\nGETTING_STARTED: npm install\nDATA_FLOW: files → graph → docs")!;
    expect(res.components).toEqual([{ name: "llm", role: "Talks to AI providers." }]);
    expect(res.patterns).toEqual(["Strategy"]);
    expect(res.gettingStarted).toEqual(["npm install"]);
    expect(res.dataFlow).toBe("files → graph → docs");
  });

  it("falls back to the first paragraph when no tags are present", () => {
    expect(parseResponse("Just some prose.\n\nMore.")!.doc.summary).toBe("Just some prose.");
    expect(parseResponse("")).toBeNull();
  });
});
