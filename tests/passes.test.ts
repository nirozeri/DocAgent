import { describe, it, expect } from "vitest";
import { executeApiPass } from "../src/passes/api.js";
import type { ParsedFile } from "../src/models/index.js";


describe("Pass 5: API", () => {
  it("detects Express-style routes", () => {
    const file: ParsedFile = {
      path: "src/routes.ts",
      language: "typescript",
      functions: [{ name: "setup", params: [], returnType: "void", startLine: 1, endLine: 5, body: 'app.get("/users", handler)\napp.post("/users", create)', comments: [], isAsync: false, isExported: true }],
      classes: [],
      imports: [],
      exports: [],
      comments: [],
    };
    const result = executeApiPass([file]);
    expect(result).not.toBeUndefined();
    expect(result!.endpoints.length).toBeGreaterThanOrEqual(2);
  });

  it("returns undefined when no endpoints found", () => {
    const file: ParsedFile = { path: "src/utils.ts", language: "typescript", functions: [], classes: [], imports: [], exports: [], comments: [] };
    const result = executeApiPass([file]);
    expect(result).toBeUndefined();
  });
});
