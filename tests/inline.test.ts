import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyDocsToSource, renderDocComment, writeInlineDocs } from "../src/inline/index.js";
import type { KnowledgeGraph, KnowledgeNode, Language, NodeDoc, NodeLevel } from "../src/models/index.js";

function node(level: NodeLevel, name: string, startLine: number, endLine: number, doc: Partial<NodeDoc> = {}, file = "f"): KnowledgeNode {
  return {
    id: `${level}:${file}#${name}`,
    level,
    name,
    path: file,
    source: { path: file, startLine, endLine },
    children: [],
    calls: [],
    calledBy: [],
    dependsOn: [],
    hash: "h",
    doc: { summary: `Does ${name} things.`, generatedBy: "llm", ...doc },
  };
}

const fnDoc: Partial<NodeDoc> = {
  params: [{ name: "x", type: "number", description: "The input value." }],
  returns: "The doubled value.",
};

function apply(src: string, lang: Language, nodes: KnowledgeNode[]) {
  return applyDocsToSource(src, lang, nodes);
}

describe("applyDocsToSource", () => {
  it("typescript: TSDoc with @param/@returns, decorator handled", () => {
    const src = ["class A {", "  @memo", "  double(x: number): number {", "    return x * 2;", "  }", "}"].join("\n");
    const r = apply(src, "typescript", [node("method", "A.double", 3, 5, fnDoc)]);
    expect(r.documented).toBe(1);
    expect(r.source).toContain("  /**\n   * Does A.double things.\n   *\n   * @param x - The input value.\n   * @returns The doubled value.\n   */\n  @memo\n  double");
  });

  it("javascript: skips existing JSDoc", () => {
    const src = ["/** existing */", "function f(x) {", "  return x;", "}"].join("\n");
    const r = apply(src, "javascript", [node("function", "f", 2, 4, fnDoc)]);
    expect(r).toMatchObject({ documented: 0, skipped: 1, source: src });
  });

  it("javascript: skips existing doc above decorator", () => {
    const src = ["/** existing */", "@dec", "class C {}"].join("\n");
    expect(apply(src, "javascript", [node("class", "C", 2, 3)]).skipped).toBe(1);
  });

  it("python: docstring inside body with body indentation, Google style", () => {
    const src = ["class A:", "    @staticmethod", "    def double(x: int) -> int:", "        return x * 2", ""].join("\n");
    const r = apply(src, "python", [node("method", "A.double", 2, 4, fnDoc)]);
    expect(r.source).toContain(
      '    def double(x: int) -> int:\n        """Does A.double things.\n\n        Args:\n            x: The input value.\n\n        Returns:\n            The doubled value.\n        """\n        return x * 2',
    );
  });

  it("python: one-line docstring for class, multi-line signature, skips existing", () => {
    const src = ["class A:", "    def f(", "        self, x,", "    ):", '        """Already."""', "        pass", ""].join("\n");
    const r = apply(src, "python", [node("class", "A", 1, 6), node("method", "A.f", 2, 6, fnDoc)]);
    expect(r.documented).toBe(1);
    expect(r.skipped).toBe(1);
    expect(r.source.startsWith('class A:\n    """Does A things."""\n    def f(')).toBe(true);
  });

  it("python: module docstring after shebang", () => {
    const src = ["#!/usr/bin/env python3", "import os", ""].join("\n");
    const r = apply(src, "python", [{ ...node("file", "m.py", 1, 2), path: "m.py" }]);
    expect(r.source).toBe('#!/usr/bin/env python3\n"""Does m.py things."""\n\nimport os\n');
  });

  it("java: Javadoc above annotations (incl. multi-line)", () => {
    const src = ["public class A {", "  @Override", "  @Foo(", "    a = 1", "  )", "  public int f(int x) {", "    return x;", "  }", "}"].join("\n");
    const r = apply(src, "java", [node("method", "A.f", 2, 8, { ...fnDoc, throws: ["IllegalStateException when broken"] })]);
    const lines = r.source.split("\n");
    expect(lines[1]).toBe("  /**");
    expect(r.source).toContain("   * @param x The input value.\n   * @return The doubled value.\n   * @throws IllegalStateException when broken\n   */\n  @Override\n  @Foo(");
  });

  it("kotlin: KDoc", () => {
    const src = ["fun f(x: Int): Int = x * 2"].join("\n");
    const r = apply(src, "kotlin", [node("function", "f", 1, 1, fnDoc)]);
    expect(r.source).toBe("/**\n * Does f things.\n *\n * @param x The input value.\n * @return The doubled value.\n */\nfun f(x: Int): Int = x * 2");
  });

  it("go: line comments starting with the symbol name; skips existing //", () => {
    const src = ["package p", "", "func Double(x int) int {", "\treturn x * 2", "}", "", "// Half halves.", "func Half(x int) int { return x / 2 }"].join("\n");
    const r = apply(src, "go", [
      node("function", "Double", 3, 5, { summary: "This function doubles the input.", ...{ params: fnDoc.params, returns: fnDoc.returns } }),
      node("function", "Half", 8, 8),
    ]);
    expect(r.skipped).toBe(1);
    expect(r.source).toContain("// Double doubles the input.\n//\n// Parameters:\n//   - x: The input value.\n//\n// Returns the doubled value.\nfunc Double");
  });

  it("rust: /// with sections, above attributes", () => {
    const src = ["#[inline]", "pub fn double(x: i32) -> i32 {", "    x * 2", "}"].join("\n");
    const r = apply(src, "rust", [node("function", "double", 2, 4, { ...fnDoc, throws: ["Never fails."] })]);
    expect(r.source).toBe(
      "/// Does double things.\n///\n/// # Arguments\n///\n/// * `x` - The input value.\n///\n/// # Returns\n///\n/// The doubled value.\n///\n/// # Errors\n///\n/// Never fails.\n#[inline]\npub fn double(x: i32) -> i32 {\n    x * 2\n}",
    );
  });

  it("rust: file header uses //!", () => {
    const r = apply("use std::io;\n", "rust", [{ ...node("file", "lib.rs", 1, 1), path: "lib.rs" }]);
    expect(r.source).toBe("//! Does lib.rs things.\n\nuse std::io;\n");
  });

  it("c: Doxygen with @brief, no @throws", () => {
    const src = "int dbl(int x) {\n  return x * 2;\n}\n";
    const r = apply(src, "c", [node("function", "dbl", 1, 3, { ...fnDoc, throws: ["nothing"] })]);
    expect(r.source).toBe("/**\n * @brief Does dbl things.\n *\n * @param x The input value.\n * @return The doubled value.\n */\nint dbl(int x) {\n  return x * 2;\n}\n");
  });

  it("cpp: doc above template line, skips existing //", () => {
    const src = ["template <typename T>", "T id(T x) { return x; }", "", "// existing", "int g() { return 1; }"].join("\n");
    const r = apply(src, "cpp", [node("function", "id", 1, 2), node("function", "g", 5, 5)]);
    expect(r).toMatchObject({ documented: 1, skipped: 1 });
    expect(r.source.startsWith("/**\n * @brief Does id things.\n */\ntemplate <typename T>")).toBe(true);
  });

  it("csharp: XML docs above attributes, preserves CRLF", () => {
    const src = ["class A", "{", "    [Obsolete]", "    public int F(int x) { return x; }", "}", ""].join("\r\n");
    const r = apply(src, "csharp", [node("method", "A.F", 3, 4, { ...fnDoc, throws: ["ArgumentException if x < 0"] })]);
    expect(r.source).toBe(
      [
        "class A",
        "{",
        "    /// <summary>",
        "    /// Does A.F things.",
        "    /// </summary>",
        '    /// <param name="x">The input value.</param>',
        "    /// <returns>The doubled value.</returns>",
        '    /// <exception cref="ArgumentException">if x &lt; 0</exception>',
        "    [Obsolete]",
        "    public int F(int x) { return x; }",
        "}",
        "",
      ].join("\r\n"),
    );
  });

  it("ignores non-LLM docs and mismatched positions", () => {
    const src = "function f() {}\n";
    const r = apply(src, "typescript", [node("function", "f", 1, 1, { generatedBy: "template" }), node("function", "zzz", 1, 1)]);
    expect(r).toMatchObject({ documented: 0, skipped: 0, source: src });
  });

  it("file header lands above a symbol doc at line 1", () => {
    const src = "export function f() {}\n";
    const r = apply(src, "typescript", [node("function", "f", 1, 1), { ...node("file", "a.ts", 1, 1), path: "a.ts" }]);
    expect(r.source).toBe("/**\n * Does a.ts things.\n *\n * @packageDocumentation\n */\n\n/**\n * Does f things.\n */\nexport function f() {}\n");
  });

  it("escapes comment terminators and wraps long text", () => {
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ") + " */";
    const lines = renderDocComment(node("function", "f", 1, 1, { summary: long }), "typescript", "");
    expect(lines.every((l) => l.length <= 100)).toBe(true);
    expect(lines.join("\n")).not.toMatch(/\*\/[\s\S]*\*\//);
  });
});

describe("writeInlineDocs (git worktree)", () => {
  let repo: string;
  const run = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { encoding: "utf-8" }).trim();

  beforeEach(() => {
    repo = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-inline-"));
    run("init", "-q", "-b", "main");
    run("config", "user.email", "t@example.com");
    run("config", "user.name", "Test");
    fs.writeFileSync(path.join(repo, "a.ts"), "export function f(x: number): number {\n  return x;\n}\n");
    fs.writeFileSync(path.join(repo, "b.py"), "def g():\n    return 1\n");
    run("add", "-A");
    run("commit", "-q", "-m", "init");
  });

  afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));

  function graph(): KnowledgeGraph {
    const fa = { ...node("function", "f", 1, 3, fnDoc, "a.ts"), language: "typescript" as Language };
    const gb = { ...node("function", "g", 1, 2, {}, "b.py"), language: "python" as Language };
    return {
      schemaVersion: "1.0",
      generator: { name: "docagent", version: "0", promptVersion: "1" },
      generatedAt: "",
      repo: { name: "r", root: repo },
      stats: { files: 2, modules: 1, classes: 0, functions: 2, byLanguage: {}, llmCalls: 0, reusedFromCache: 0 },
      rootId: "solution",
      nodes: { [fa.id]: fa, [gb.id]: gb },
      solution: { techStack: [], entryPoints: [], manifests: [], architecture: { overview: "", components: [], patterns: [] } },
    };
  }

  it("commits docs on a new branch without touching the working tree", async () => {
    // Dirty the working tree: b.py modified (so it must be skipped), plus an untracked file.
    fs.writeFileSync(path.join(repo, "b.py"), "def g():\n    return 2\n");
    fs.writeFileSync(path.join(repo, "scratch.txt"), "wip");
    const statusBefore = run("status", "--porcelain");

    const res = await writeInlineDocs(graph(), {
      repoPath: repo,
      branchName: "docagent/test",
      extraFiles: [{ path: "AGENTS.md", content: "# Agents\n" }, { path: "a.ts", content: "clobber" }],
    });

    expect(res.branch).toBe("docagent/test");
    expect(res.filesModified).toEqual(["a.ts"]);
    expect(res.filesSkippedChanged).toEqual(["b.py"]);
    expect(res.symbolsDocumented).toBe(1);

    expect(run("rev-parse", "--abbrev-ref", "HEAD")).toBe("main");
    expect(run("status", "--porcelain")).toBe(statusBefore);
    expect(fs.readFileSync(path.join(repo, "a.ts"), "utf-8")).not.toContain("/**");

    const committed = run("show", "docagent/test:a.ts");
    expect(committed).toContain("@param x - The input value.");
    expect(committed).toContain("export function f");
    expect(run("show", "docagent/test:AGENTS.md")).toBe("# Agents");
    expect(run("rev-parse", "docagent/test")).toBe(res.commit);
    expect(run("worktree", "list").split("\n")).toHaveLength(1);
  });

  it("moves one rolling branch to each new docs commit", async () => {
    const first = await writeInlineDocs(graph(), { repoPath: repo, branchName: "docagent/docs-main", replaceBranch: true });
    expect(first.branch).toBe("docagent/docs-main");
    fs.appendFileSync(path.join(repo, "b.py"), "# more\n");
    run("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qam", "more");
    const second = await writeInlineDocs(graph(), { repoPath: repo, branchName: "docagent/docs-main", replaceBranch: true });
    expect(second.branch).toBe("docagent/docs-main");
    expect(run("rev-parse", "docagent/docs-main")).toBe(second.commit);
    expect(run("rev-parse", "docagent/docs-main~1")).toBe(run("rev-parse", "main")); // on top of the newest commit
    expect(run("branch", "--list", "docagent/*").split("\n")).toHaveLength(1);
  });

  it("keeps the rolling branch when a run has nothing new", async () => {
    const first = await writeInlineDocs(graph(), { repoPath: repo, branchName: "docagent/docs-main", replaceBranch: true });
    const g = graph();
    for (const n of Object.values(g.nodes)) n.doc.generatedBy = "template";
    await writeInlineDocs(g, { repoPath: repo, branchName: "docagent/docs-main", replaceBranch: true });
    expect(run("rev-parse", "docagent/docs-main")).toBe(first.commit);
  });

  it("adds a numeric suffix when the branch exists", async () => {
    run("branch", "docagent/test");
    const res = await writeInlineDocs(graph(), { repoPath: repo, branchName: "docagent/test" });
    expect(res.branch).toBe("docagent/test-2");
  });

  it("deletes the branch when there is nothing to document", async () => {
    const g = graph();
    for (const n of Object.values(g.nodes)) n.doc.generatedBy = "template";
    const res = await writeInlineDocs(g, { repoPath: repo, branchName: "docagent/empty" });
    expect(res.skippedReason).toBe("nothing to document");
    expect(run("branch", "--list", "docagent/empty")).toBe("");
  });

  it("reports non-git directories", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-nogit-"));
    const res = await writeInlineDocs(graph(), { repoPath: dir });
    expect(res.skippedReason).toBe("not a git repository");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("direct mode writes into the working files and commits nothing", async () => {
    const before = fs.readFileSync(path.join(repo, "b.py"), "utf-8");
    // b.py changed after DocAgent read it, so its comment positions can't be trusted.
    const expected = new Map([["a.ts", fs.readFileSync(path.join(repo, "a.ts"), "utf-8")], ["b.py", "def g():\n    return 0\n"]]);
    const res = await writeInlineDocs(graph(), {
      repoPath: repo,
      mode: "direct",
      expected,
      extraFiles: [{ path: "AGENTS.md", content: "# Agents\n" }],
    });

    expect(res.mode).toBe("direct");
    expect(res.branch).toBeUndefined();
    expect(res.filesModified).toEqual(["a.ts"]);
    expect(res.filesSkippedChanged).toEqual(["b.py"]);
    expect(fs.readFileSync(path.join(repo, "a.ts"), "utf-8")).toContain("@param x - The input value.");
    expect(fs.readFileSync(path.join(repo, "b.py"), "utf-8")).toBe(before);
    expect(fs.readFileSync(path.join(repo, "AGENTS.md"), "utf-8")).toBe("# Agents\n");
    expect(run("branch", "--list")).toBe("* main");
    expect(run("rev-list", "--count", "HEAD")).toBe("1");
  });

  it("direct mode works outside git", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-nogit-"));
    fs.writeFileSync(path.join(dir, "a.ts"), "export function f(x: number): number {\n  return x;\n}\n");
    const res = await writeInlineDocs(graph(), { repoPath: dir, mode: "direct" });
    expect(res.filesModified).toEqual(["a.ts"]);
    expect(fs.readFileSync(path.join(dir, "a.ts"), "utf-8")).toContain("/**");
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("dryRun reports edits without touching git", async () => {
    const res = await writeInlineDocs(graph(), { repoPath: repo, dryRun: true });
    expect(res.filesModified.sort()).toEqual(["a.ts", "b.py"]);
    expect(run("branch", "--list")).toBe("* main");
  });
});
