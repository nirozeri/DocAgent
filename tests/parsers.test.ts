import { describe, it, expect } from "vitest";
import { TypeScriptParser } from "../src/parsers/typescript.js";
import { FallbackParser } from "../src/parsers/fallback.js";

describe("TypeScriptParser", () => {
  const parser = new TypeScriptParser();

  it("extracts functions", async () => {
    const source = `export function add(a: number, b: number): number {
  return a + b;
}`;
    const result = await parser.parse("test.ts", source);
    expect(result.functions).toHaveLength(1);
    expect(result.functions[0]!.name).toBe("add");
    expect(result.functions[0]!.params).toHaveLength(2);
    expect(result.functions[0]!.isExported).toBe(true);
  });

  it("extracts classes with methods", async () => {
    const source = `export class Calculator {
  private value: number;
  add(n: number): number { return this.value + n; }
}`;
    const result = await parser.parse("calc.ts", source);
    expect(result.classes).toHaveLength(1);
    expect(result.classes[0]!.name).toBe("Calculator");
    expect(result.classes[0]!.methods).toHaveLength(1);
    expect(result.classes[0]!.isExported).toBe(true);
  });

  it("extracts imports", async () => {
    const source = `import { readFile } from "node:fs/promises";
import path from "node:path";`;
    const result = await parser.parse("test.ts", source);
    expect(result.imports).toHaveLength(2);
    expect(result.imports[0]!.source).toBe("node:fs/promises");
    expect(result.imports[1]!.isDefault).toBe(true);
  });

  it("extracts exports", async () => {
    const source = `export function hello() {}
export class World {}
export interface Greeting {}
export type Name = string;`;
    const result = await parser.parse("test.ts", source);
    expect(result.exports).toHaveLength(4);
  });

  it("returns function body", async () => {
    const source = `function greet(name: string): string {
  const msg = "Hello " + name;
  return msg;
}`;
    const result = await parser.parse("test.ts", source);
    expect(result.functions[0]!.body).toContain("Hello");
  });
});

describe("FallbackParser", () => {
  const parser = new FallbackParser();

  it("extracts Python functions", async () => {
    const source = `def hello(name: str) -> str:
    return f"Hello {name}"

def add(a, b):
    return a + b`;
    const result = await parser.parse("test.py", source);
    expect(result.functions).toHaveLength(2);
    expect(result.functions[0]!.name).toBe("hello");
  });

  it("extracts Go functions", async () => {
    const source = `func main() {
  fmt.Println("hello")
}

func Add(a int, b int) int {
  return a + b
}`;
    const result = await parser.parse("main.go", source);
    expect(result.functions).toHaveLength(2);
    expect(result.functions[0]!.name).toBe("main");
  });

  it("extracts comments", async () => {
    const source = `# This is a comment
# Another comment
def hello():
    pass`;
    const result = await parser.parse("test.py", source);
    expect(result.comments.length).toBeGreaterThan(0);
    expect(result.comments[0]!.text).toBe("This is a comment");
  });

  it("handles empty files gracefully", async () => {
    const result = await parser.parse("empty.py", "");
    expect(result.functions).toEqual([]);
    expect(result.comments).toEqual([]);
  });
});

describe("TypeScriptParser calls and arrow functions", () => {
  const parser = new TypeScriptParser();

  it("collects calls from functions and methods", async () => {
    const source = `function run() {
  helper();
  this.repo.save(1);
  new Thing();
}
class A {
  go() { return run(); }
}`;
    const result = await parser.parse("calls.ts", source);
    expect(result.functions[0]!.calls).toEqual(expect.arrayContaining(["helper", "save", "Thing"]));
    expect(result.classes[0]!.methods[0]!.calls).toEqual(["run"]);
  });

  it("treats const arrow/function expressions as functions", async () => {
    const source = `export const add = (a: number, b: number): number => {
  return sum(a, b);
};
const hidden = async function (x: string) { return x; };
const notFn = 42;`;
    const result = await parser.parse("arrow.ts", source);
    const names = result.functions.map((f) => f.name);
    expect(names).toEqual(["add", "hidden"]);
    const add = result.functions[0]!;
    expect(add.isExported).toBe(true);
    expect(add.startLine).toBe(1);
    expect(add.endLine).toBe(3);
    expect(add.params).toHaveLength(2);
    expect(add.calls).toEqual(["sum"]);
    expect(result.functions[1]!.isAsync).toBe(true);
    expect(result.functions[1]!.isExported).toBe(false);
    expect(result.exports.map((e) => e.name)).toContain("add");
  });
});

describe("TypeScriptParser on plain JavaScript", () => {
  it("parses `export default function` without crashing the type checker", async () => {
    const parsed = await new TypeScriptParser().parse("index.js", "export default function isPlain(value) {\n  return typeof value === 'object';\n}\n");
    expect(parsed.functions.map((f) => f.name)).toEqual(["isPlain"]);
  });
});
