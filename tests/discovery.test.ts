import { describe, it, expect } from "vitest";
import { detectLanguage } from "../src/discovery/index.js";

describe("File Discovery", () => {
  describe("detectLanguage", () => {
    it("detects TypeScript", () => {
      expect(detectLanguage("app.ts")).toBe("typescript");
      expect(detectLanguage("component.tsx")).toBe("typescript");
    });

    it("detects JavaScript", () => {
      expect(detectLanguage("index.js")).toBe("javascript");
      expect(detectLanguage("app.jsx")).toBe("javascript");
    });

    it("detects Python", () => {
      expect(detectLanguage("main.py")).toBe("python");
    });

    it("detects Java", () => {
      expect(detectLanguage("App.java")).toBe("java");
    });

    it("detects Go", () => {
      expect(detectLanguage("main.go")).toBe("go");
    });

    it("detects Rust", () => {
      expect(detectLanguage("lib.rs")).toBe("rust");
    });

    it("detects C/C++", () => {
      expect(detectLanguage("main.c")).toBe("c");
      expect(detectLanguage("app.cpp")).toBe("cpp");
      expect(detectLanguage("util.hpp")).toBe("cpp");
    });

    it("detects C#", () => {
      expect(detectLanguage("Program.cs")).toBe("csharp");
    });

    it("returns unknown for unsupported extensions", () => {
      expect(detectLanguage("readme.md")).toBe("unknown");
      expect(detectLanguage("data.json")).toBe("unknown");
      expect(detectLanguage("image.png")).toBe("unknown");
    });
  });
});
