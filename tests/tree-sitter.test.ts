import { describe, it, expect } from "vitest";
import { TreeSitterParser } from "../src/parsers/tree-sitter.js";
import fsp from "node:fs/promises";
import path from "node:path";

const FIXTURES_DIR = path.join(import.meta.dirname, "fixtures");

describe("TreeSitterParser", () => {
  const parser = new TreeSitterParser();

  describe("Python", () => {
    it("extracts functions and classes from Python", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.py"), "utf-8");
      const result = await parser.parse("sample.py", source);

      expect(result.language).toBe("python");
      expect(result.functions.length).toBeGreaterThanOrEqual(2);
      expect(result.classes.length).toBeGreaterThanOrEqual(1);

      const fnNames = result.functions.map((f) => f.name);
      expect(fnNames).toContain("calculate_sum");
      expect(fnNames).toContain("fetch_data");

      const classNames = result.classes.map((c) => c.name);
      expect(classNames).toContain("DataProcessor");
    });

    it("extracts imports from Python", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.py"), "utf-8");
      const result = await parser.parse("sample.py", source);

      expect(result.imports.length).toBeGreaterThanOrEqual(2);
      const sources = result.imports.map((i) => i.source);
      expect(sources).toContain("os");
      expect(sources).toContain("pathlib");
    });
  });

  describe("Java", () => {
    it("extracts class and methods from Java", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "Sample.java"), "utf-8");
      const result = await parser.parse("Sample.java", source);

      expect(result.language).toBe("java");
      expect(result.classes.length).toBeGreaterThanOrEqual(1);
      expect(result.classes[0]?.name).toBe("Helper");

      const methodNames = result.classes[0]!.methods.map((f) => f.name);
      expect(methodNames).toContain("getName");
      expect(methodNames).toContain("processItems");
      expect(result.functions).toHaveLength(0);
    });

    it("extracts imports from Java", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "Sample.java"), "utf-8");
      const result = await parser.parse("Sample.java", source);

      expect(result.imports.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("Go", () => {
    it("extracts functions and struct from Go", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.go"), "utf-8");
      const result = await parser.parse("sample.go", source);

      expect(result.language).toBe("go");
      expect(result.functions.length).toBeGreaterThanOrEqual(1);

      const fnNames = result.functions.map((f) => f.name);
      expect(fnNames).toContain("ProcessData");

      expect(result.classes.length).toBeGreaterThanOrEqual(1);
      expect(result.classes[0]?.name).toBe("Server");
    });

    it("correctly identifies exported Go functions", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.go"), "utf-8");
      const result = await parser.parse("sample.go", source);

      const exported = result.functions.filter((f) => f.isExported);
      const exportedNames = exported.map((f) => f.name);
      expect(exportedNames).toContain("ProcessData");
    });
  });

  describe("Rust", () => {
    it("extracts functions and struct from Rust", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.rs"), "utf-8");
      const result = await parser.parse("sample.rs", source);

      expect(result.language).toBe("rust");
      expect(result.functions.length).toBeGreaterThanOrEqual(1);

      const fnNames = result.functions.map((f) => f.name);
      expect(fnNames).toContain("fibonacci");

      expect(result.classes.length).toBeGreaterThanOrEqual(1);
      expect(result.classes[0]?.name).toBe("Cache");
    });

    it("extracts use declarations from Rust", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.rs"), "utf-8");
      const result = await parser.parse("sample.rs", source);

      expect(result.imports.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe("C", () => {
    it("extracts functions and struct from C", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.c"), "utf-8");
      const result = await parser.parse("sample.c", source);

      expect(result.language).toBe("c");
      expect(result.functions.length).toBeGreaterThanOrEqual(2);

      const fnNames = result.functions.map((f) => f.name);
      expect(fnNames).toContain("calculate_distance");
      expect(fnNames).toContain("greet");
    });

    it("extracts includes from C", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.c"), "utf-8");
      const result = await parser.parse("sample.c", source);

      expect(result.imports.length).toBeGreaterThanOrEqual(2);
      const sources = result.imports.map((i) => i.source);
      expect(sources).toContain("stdio.h");
    });
  });

  describe("C++", () => {
    it("extracts class and functions from C++", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.cpp"), "utf-8");
      const result = await parser.parse("sample.cpp", source);

      expect(result.language).toBe("cpp");
      expect(result.classes.length).toBeGreaterThanOrEqual(1);
      expect(result.classes[0]?.name).toBe("StringUtils");

      const fnNames = result.functions.map((f) => f.name);
      expect(fnNames).toContain("concatenate");
    });
  });

  describe("C#", () => {
    it("extracts class and methods from C#", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "Sample.cs"), "utf-8");
      const result = await parser.parse("Sample.cs", source);

      expect(result.language).toBe("csharp");
      expect(result.classes.length).toBeGreaterThanOrEqual(1);
      expect(result.classes[0]?.name).toBe("UserService");

      const methodNames = result.classes[0]!.methods.map((f) => f.name);
      expect(methodNames).toContain("GetUsers");
      expect(methodNames).toContain("CreateUser");
    });

    it("extracts using directives from C#", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "Sample.cs"), "utf-8");
      const result = await parser.parse("Sample.cs", source);

      expect(result.imports.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe("Kotlin", () => {
    it("extracts class and functions from Kotlin", async () => {
      const source = await fsp.readFile(path.join(FIXTURES_DIR, "sample.kt"), "utf-8");
      const result = await parser.parse("sample.kt", source);

      expect(result.language).toBe("kotlin");
      expect(result.classes.length).toBeGreaterThanOrEqual(1);
      expect(result.classes[0]?.name).toBe("ItemRepository");

      expect(result.classes[0]!.methods.map((f) => f.name)).toContain("findById");
      expect(result.functions.map((f) => f.name)).toContain("generateId");
    });
  });

  describe("Error handling", () => {
    it("returns empty ParsedFile for empty source", async () => {
      const result = await parser.parse("empty.py", "");
      expect(result.functions).toEqual([]);
      expect(result.classes).toEqual([]);
    });

    it("does not throw on unparseable content", async () => {
      const result = await parser.parse("garbage.py", "!@#$%^&*() random garbage");
      expect(result).toBeDefined();
      expect(result.path).toBe("garbage.py");
    });
  });
});

// ─── Structural accuracy (real tree-sitter) ─────────────────────────────────

async function parseFixture(name: string) {
  const source = await fsp.readFile(path.join(FIXTURES_DIR, name), "utf-8");
  return new TreeSitterParser().parse(name, source);
}

describe("TreeSitterParser structure", () => {
  const parser = new TreeSitterParser();

  it("Python: multi-line ranges, nested methods, docstrings, async, exports", async () => {
    const r = await parseFixture("sample.py");
    const sum = r.functions.find((f) => f.name === "calculate_sum")!;
    expect(sum.startLine).toBe(7);
    expect(sum.endLine).toBe(9);
    expect(sum.body).toContain("return a + b");
    expect(sum.comments).toContain("Calculate the sum of two numbers.");
    expect(sum.params.map((p) => p.type)).toEqual(["int", "int"]);
    expect(sum.returnType).toBe("int");

    const fetch = r.functions.find((f) => f.name === "fetch_data")!;
    expect(fetch.isAsync).toBe(true);
    expect(fetch.params[1]).toMatchObject({ name: "timeout", optional: true });

    const cls = r.classes.find((c) => c.name === "DataProcessor")!;
    expect(cls.comments).toContain("Process data records.");
    expect(cls.endLine).toBeGreaterThan(cls.startLine);
    const methods = cls.methods.map((m) => m.name);
    expect(methods).toEqual(["__init__", "process", "_internal_method"]);
    expect(r.functions.map((f) => f.name)).not.toContain("process");
    expect(cls.methods.find((m) => m.name === "process")!.params.map((p) => p.name)).toEqual(["records"]);
    expect(cls.methods.find((m) => m.name === "_internal_method")!.isExported).toBe(false);
  });

  it("Python: calls, inheritance and decorators", async () => {
    const r = await parser.parse("svc.py", [
      "class Base:",
      "    pass",
      "",
      "class Service(Base, Mixin):",
      "    @staticmethod",
      "    def run(x):",
      "        helper(x)",
      "        self.repo.save(x)",
      "        return os.path.join('a', 'b')",
    ].join("\n"));
    const svc = r.classes.find((c) => c.name === "Service")!;
    expect(svc.extends).toBe("Base");
    expect(svc.implements).toEqual(["Mixin"]);
    const run = svc.methods[0]!;
    expect(run.name).toBe("run");
    expect(run.calls).toEqual(expect.arrayContaining(["helper", "save", "join"]));
  });

  it("Java: methods nested in class with calls and visibility", async () => {
    const r = await parseFixture("Sample.java");
    const cls = r.classes[0]!;
    expect(cls.startLine).toBe(9);
    expect(cls.endLine).toBe(27);
    expect(cls.comments.join(" ")).toContain("Sample Java class");
    expect(cls.properties.map((p) => p.name)).toContain("name");
    const process = cls.methods.find((m) => m.name === "processItems")!;
    expect(process.calls).toEqual(expect.arrayContaining(["stream", "limit", "toList"]));
    expect(process.params).toEqual([
      { name: "items", type: "List<String>", optional: false },
      { name: "limit", type: "int", optional: false },
    ]);
    expect(process.returnType).toBe("List<String>");
    expect(cls.methods.find((m) => m.name === "internalMethod")!.isExported).toBe(false);
  });

  it("Java: extends/implements and interfaces", async () => {
    const r = await parser.parse("A.java", [
      "public class A extends B implements C, D {",
      "  @Override",
      "  private void run() { go(); }",
      "}",
      "interface Shape { double area(); }",
    ].join("\n"));
    const a = r.classes.find((c) => c.name === "A")!;
    expect(a.extends).toBe("B");
    expect(a.implements).toEqual(["C", "D"]);
    expect(a.methods[0]!.isExported).toBe(false);
    expect(a.methods[0]!.calls).toEqual(["go"]);
    expect(r.classes.map((c) => c.name)).toContain("Shape");
  });

  it("Go: receiver methods attach to struct, calls via selector", async () => {
    const r = await parseFixture("sample.go");
    const server = r.classes.find((c) => c.name === "Server")!;
    expect(server.properties.map((p) => p.name)).toEqual(["Host", "Port"]);
    const start = server.methods.find((m) => m.name === "Start")!;
    expect(start.startLine).toBe(25);
    expect(start.endLine).toBe(28);
    expect(start.calls).toContain("Printf");
    expect(start.comments).toContain("Start launches the server.");
    expect(r.functions.map((f) => f.name)).not.toContain("Start");
    expect(r.functions.find((f) => f.name === "ProcessData")!.calls).toContain("Repeat");
    expect(r.functions.find((f) => f.name === "helper")!.isExported).toBe(false);
  });

  it("Go: interfaces and methods on types declared elsewhere", async () => {
    const r = await parser.parse("x.go", [
      "package x",
      "type Store interface {",
      "  Get(k string) string",
      "}",
      "func (c Cache) Put(k string, v string) { c.store(k, v) }",
    ].join("\n"));
    expect(r.classes.map((c) => c.name)).toEqual(expect.arrayContaining(["Store", "Cache"]));
    const put = r.classes.find((c) => c.name === "Cache")!.methods[0]!;
    expect(put.params.map((p) => p.name)).toEqual(["k", "v"]);
    expect(put.calls).toEqual(["store"]);
  });

  it("Rust: impl methods attach to struct, recursion and calls", async () => {
    const r = await parseFixture("sample.rs");
    const fib = r.functions.find((f) => f.name === "fibonacci")!;
    expect(fib.endLine).toBe(11);
    expect(fib.calls).toEqual(["fibonacci"]);
    expect(fib.comments).toContain("Calculate the fibonacci number at position n.");
    expect(fib.isExported).toBe(true);
    expect(r.functions.find((f) => f.name === "internal_helper")!.isExported).toBe(false);

    const cache = r.classes.find((c) => c.name === "Cache")!;
    expect(cache.methods.map((m) => m.name)).toEqual(["new", "get", "set"]);
    expect(cache.methods.find((m) => m.name === "set")!.calls).toEqual(["insert"]);
    expect(cache.properties.map((p) => p.name)).toEqual(["data"]);
    expect(r.functions.map((f) => f.name)).not.toContain("get");
  });

  it("Rust: trait impls and traits", async () => {
    const r = await parser.parse("t.rs", [
      "pub trait Shape { fn area(&self) -> f64; }",
      "struct Sq { s: f64 }",
      "impl Shape for Sq {",
      "  fn area(&self) -> f64 { self.s * self.s }",
      "}",
    ].join("\n"));
    expect(r.classes.find((c) => c.name === "Shape")!.methods.map((m) => m.name)).toEqual(["area"]);
    const sq = r.classes.find((c) => c.name === "Sq")!;
    expect(sq.implements).toEqual(["Shape"]);
    expect(sq.methods.map((m) => m.name)).toEqual(["area"]);
  });

  it("C: functions, structs, static, calls", async () => {
    const r = await parseFixture("sample.c");
    const dist = r.functions.find((f) => f.name === "calculate_distance")!;
    expect(dist.startLine).toBe(11);
    expect(dist.endLine).toBe(15);
    expect(dist.calls).toEqual(["sqrt"]);
    expect(dist.returnType).toBe("double");
    expect(dist.comments).toContain("Calculate the distance between two points");
    expect(r.functions.find((f) => f.name === "increment_counter")!.isExported).toBe(false);
    expect(r.functions.find((f) => f.name === "greet")!.params[0]).toMatchObject({ name: "name", type: "const char*" });
    const point = r.classes.find((c) => c.name === "Point")!;
    expect(point.properties.map((p) => p.name)).toEqual(["x", "y"]);
  });

  it("C++: in-class and out-of-class methods, namespaces", async () => {
    const r = await parseFixture("sample.cpp");
    const utils = r.classes.find((c) => c.name === "StringUtils")!;
    expect(utils.methods.map((m) => m.name)).toEqual(["trim", "split"]);
    expect(utils.methods[1]!.endLine).toBe(14);
    expect(r.functions.map((f) => f.name)).toEqual(["concatenate"]);

    const r2 = await parser.parse("w.cpp", [
      "namespace app {",
      "class Widget : public Base {",
      " public:",
      "  void draw();",
      "};",
      "void Widget::draw() {",
      "  render();",
      "}",
      "}",
    ].join("\n"));
    const widget = r2.classes.find((c) => c.name === "Widget")!;
    expect(widget.extends).toBe("Base");
    expect(widget.methods).toHaveLength(1);
    expect(widget.methods[0]!.startLine).toBe(6);
    expect(widget.methods[0]!.calls).toEqual(["render"]);
    expect(r2.functions).toHaveLength(0);
  });

  it("C#: methods, async, visibility, namespaces, calls", async () => {
    const r = await parseFixture("Sample.cs");
    const svc = r.classes.find((c) => c.name === "UserService")!;
    expect(svc.comments.join(" ")).toContain("Sample C# class for parser testing.");
    expect(svc.methods.find((m) => m.name === "CreateUser")!.isAsync).toBe(true);
    expect(svc.methods.find((m) => m.name === "ValidateInput")!.isExported).toBe(false);
    expect(svc.methods.find((m) => m.name === "ValidateInput")!.calls).toContain("IsNullOrEmpty");

    const r2 = await parser.parse("N.cs", "namespace App { public class Repo : IRepo { public void Save() { Log(); } } }");
    const repo = r2.classes.find((c) => c.name === "Repo")!;
    expect(repo.extends).toBe("IRepo");
    expect(repo.methods[0]!.calls).toEqual(["Log"]);
  });

  it("Kotlin: suspend, private, constructor properties, calls", async () => {
    const r = await parseFixture("sample.kt");
    const repo = r.classes.find((c) => c.name === "ItemRepository")!;
    expect(repo.comments.join(" ")).toContain("Repository for managing items.");
    expect(repo.properties.map((p) => p.name)).toEqual(["tableName"]);
    const save = repo.methods.find((m) => m.name === "save")!;
    expect(save.isAsync).toBe(true);
    expect(save.endLine).toBe(16);
    expect(save.calls).toEqual(expect.arrayContaining(["delay", "randomUUID", "toString"]));
    expect(save.returnType).toBe("String");
    expect(repo.methods.find((m) => m.name === "validate")!.isExported).toBe(false);
    expect(r.functions.map((f) => f.name)).toEqual(["generateId"]);
  });
});
