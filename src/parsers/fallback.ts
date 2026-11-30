import type { Language, LanguageParser, ParsedComment, ParsedFile, ParsedFunction } from "../models/index.js";

const FUNCTION_PATTERNS: Record<string, RegExp> = {
  python: /^(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*(\S+))?:/gm,
  java: /(?:public|private|protected)?\s*(?:static\s+)?(?:\w+(?:<[^>]+>)?)\s+(\w+)\s*\(([^)]*)\)/gm,
  go: /^func\s+(?:\([^)]+\)\s+)?(\w+)\s*\(([^)]*)\)(?:\s*(?:\([^)]+\)|[\w.*]+))?\s*\{/gm,
  rust: /^(?:pub\s+)?(?:async\s+)?fn\s+(\w+)(?:<[^>]+>)?\s*\(([^)]*)\)(?:\s*->\s*(\S+))?\s*\{/gm,
  csharp: /(?:public|private|protected|internal)?\s*(?:static\s+)?(?:async\s+)?(?:\w+(?:<[^>]+>)?)\s+(\w+)\s*\(([^)]*)\)/gm,
};

export class FallbackParser implements LanguageParser {
  languages: Language[] = ["python", "java", "kotlin", "go", "rust", "c", "cpp", "csharp", "unknown"];

  async parse(filePath: string, source: string): Promise<ParsedFile> {
    const language = this.detectFromPath(filePath);
    return {
      path: filePath,
      language,
      functions: this.extractFunctions(source, language),
      classes: [],
      imports: [],
      exports: [],
      comments: this.extractComments(source, language),
    };
  }

  private extractFunctions(source: string, language: Language): ParsedFunction[] {
    const pattern = FUNCTION_PATTERNS[language];
    if (!pattern) return [];

    const functions: ParsedFunction[] = [];
    let match: RegExpExecArray | null;

    // Reset regex state
    pattern.lastIndex = 0;
    while ((match = pattern.exec(source)) !== null) {
      const name = match[1] ?? "";
      const paramsStr = match[2] ?? "";
      const returnType = match[3] ?? "void";
      const lineNum = source.slice(0, match.index).split("\n").length;

      // Get function body (approximate: find matching brace or next function)
      const bodyStart = match.index;
      const bodyEnd = this.findFunctionEnd(source, bodyStart, language);
      const body = source.slice(bodyStart, bodyEnd);

      functions.push({
        name,
        params: this.parseParams(paramsStr),
        returnType,
        startLine: lineNum,
        endLine: lineNum + body.split("\n").length - 1,
        body: body.length > 5000 ? body.slice(0, 2000) + "\n// ... truncated ..." : body,
        comments: [],
        isAsync: match[0]?.includes("async") ?? false,
        isExported: match[0]?.includes("pub") || match[0]?.includes("public") || false,
      });
    }
    return functions;
  }

  private parseParams(paramsStr: string): Array<{ name: string; type: string; optional: boolean }> {
    if (!paramsStr.trim()) return [];
    return paramsStr.split(",").map((p) => {
      const parts = p.trim().split(/[:\s]+/);
      return { name: parts[0] ?? "", type: parts.slice(1).join(" ") || "unknown", optional: p.includes("?") };
    });
  }

  private findFunctionEnd(source: string, start: number, language: Language): number {
    if (language === "python") {
      // Python: find next line at same or lower indentation
      const lines = source.slice(start).split("\n");
      const indent = (lines[0]?.match(/^\s*/)?.[0] ?? "").length;
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i]!;
        if (line.trim() === "") continue;
        const lineIndent = (line.match(/^\s*/)?.[0] ?? "").length;
        if (lineIndent <= indent && line.trim().length > 0) {
          return start + lines.slice(0, i).join("\n").length;
        }
      }
      return start + source.slice(start).length;
    }

    // Brace-based languages
    let depth = 0;
    let inString = false;
    let stringChar = "";
    for (let i = start; i < source.length; i++) {
      const ch = source[i]!;
      if (inString) {
        if (ch === stringChar && source[i - 1] !== "\\") inString = false;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") { inString = true; stringChar = ch; continue; }
      if (ch === "{") depth++;
      if (ch === "}") { depth--; if (depth === 0) return i + 1; }
    }
    return Math.min(start + 3000, source.length);
  }

  private extractComments(source: string, language: Language): ParsedComment[] {
    const comments: ParsedComment[] = [];
    const commentChar = language === "python" ? "#" : "//";
    const lines = source.split("\n");

    for (let i = 0; i < lines.length && comments.length < 100; i++) {
      const trimmed = lines[i]!.trim();
      if (trimmed.startsWith(commentChar)) {
        comments.push({ text: trimmed.slice(commentChar.length).trim(), line: i + 1, isBlock: false });
      }
    }
    return comments;
  }

  private detectFromPath(filePath: string): Language {
    if (filePath.endsWith(".py")) return "python";
    if (filePath.endsWith(".java")) return "java";
    if (filePath.endsWith(".kt") || filePath.endsWith(".kts")) return "kotlin";
    if (filePath.endsWith(".go")) return "go";
    if (filePath.endsWith(".rs")) return "rust";
    if (filePath.endsWith(".c") || filePath.endsWith(".h")) return "c";
    if (filePath.endsWith(".cpp") || filePath.endsWith(".cc") || filePath.endsWith(".hpp")) return "cpp";
    if (filePath.endsWith(".cs")) return "csharp";
    return "unknown";
  }
}
