import type { Language, LanguageParser, ParsedFile, ParsedFunction, ParsedClass, ParsedImport, ParsedExport, ParsedComment, Param } from "../models/index.js";

/**
 * Line-based regex parser for non-TypeScript languages.
 * Used only as a fallback when tree-sitter is unavailable or fails on a file.
 * Function/class ranges are single-line approximations.
 */
export class RegexParser implements LanguageParser {
  languages: Language[] = ["python", "java", "go", "rust", "c", "cpp", "csharp", "kotlin"];

  async parse(filePath: string, source: string): Promise<ParsedFile> {
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
    return this.parseWithRegex(filePath, source, this.detectLanguage(ext));
  }

  private parseWithRegex(filePath: string, source: string, language: Language): ParsedFile {
    const lines = source.split("\n");
    const functions = this.extractFunctions(lines, language);
    const classes = this.extractClasses(lines, language);
    const imports = this.extractImports(lines, language);
    const exports = this.extractExports(lines, language, functions, classes);
    const comments = this.extractComments(lines, language);

    return {
      path: filePath,
      language,
      functions,
      classes,
      imports,
      exports,
      comments,
    };
  }

  private extractFunctions(lines: string[], language: Language): ParsedFunction[] {
    const functions: ParsedFunction[] = [];
    const patterns = this.getFunctionPatterns(language);

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      for (const pattern of patterns) {
        const match = line.match(pattern.regex);
        if (match) {
          const name = match[pattern.nameGroup] ?? "anonymous";
          const paramsStr = match[pattern.paramsGroup] ?? "";
          const params = this.parseParams(paramsStr, language);
          const returnType = match[pattern.returnGroup] ?? "";
          const comments = this.getLeadingComments(lines, i, language);

          functions.push({
            name,
            params,
            returnType: returnType || "void",
            startLine: i + 1,
            endLine: i + 1,
            body: line,
            comments,
            isAsync: line.includes("async"),
            isExported: this.isExported(line, language),
          });
          break;
        }
      }
    }
    return functions;
  }

  private extractClasses(lines: string[], language: Language): ParsedClass[] {
    const classes: ParsedClass[] = [];
    const pattern = this.getClassPattern(language);
    if (!pattern) return classes;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const match = line.match(pattern.regex);
      if (match) {
        const name = match[pattern.nameGroup] ?? "Unknown";
        const extendsClause = match[pattern.extendsGroup] ?? undefined;
        const comments = this.getLeadingComments(lines, i, language);

        classes.push({
          name,
          methods: [],
          properties: [],
          extends: extendsClause,
          startLine: i + 1,
          endLine: i + 1,
          comments,
          isExported: this.isExported(line, language),
        });
      }
    }
    return classes;
  }

  private extractImports(lines: string[], language: Language): ParsedImport[] {
    const imports: ParsedImport[] = [];
    const patterns = this.getImportPatterns(language);

    for (const line of lines) {
      for (const pattern of patterns) {
        const match = line.match(pattern.regex);
        if (match) {
          const source = match[pattern.sourceGroup] ?? "";
          const names = match[pattern.namesGroup]?.split(",").map((s) => s.trim()).filter(Boolean) ?? [];
          imports.push({ source, names, isDefault: names.length <= 1 });
          break;
        }
      }
    }
    return imports;
  }

  private extractExports(_lines: string[], _language: Language, functions: ParsedFunction[], classes: ParsedClass[]): ParsedExport[] {
    const exports: ParsedExport[] = [];
    for (const fn of functions) {
      if (fn.isExported) {
        exports.push({ name: fn.name, kind: "function" });
      }
    }
    for (const cls of classes) {
      if (cls.isExported) {
        exports.push({ name: cls.name, kind: "class" });
      }
    }
    return exports;
  }

  private extractComments(lines: string[], language: Language): ParsedComment[] {
    const comments: ParsedComment[] = [];
    const lineComment = this.getLineCommentPrefix(language);
    const blockStart = this.getBlockCommentStart(language);
    const blockEnd = this.getBlockCommentEnd(language);

    let inBlock = false;
    let blockText = "";
    let blockStartLine = 0;

    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();

      if (inBlock) {
        blockText += "\n" + line;
        if (line.includes(blockEnd)) {
          inBlock = false;
          comments.push({ text: blockText, line: blockStartLine + 1, isBlock: true });
          blockText = "";
        }
        continue;
      }

      if (blockStart && line.startsWith(blockStart)) {
        inBlock = true;
        blockStartLine = i;
        blockText = line;
        if (line.includes(blockEnd) && line.indexOf(blockEnd) > line.indexOf(blockStart)) {
          inBlock = false;
          comments.push({ text: blockText, line: i + 1, isBlock: true });
          blockText = "";
        }
        continue;
      }

      if (lineComment && line.startsWith(lineComment)) {
        comments.push({ text: line.slice(lineComment.length).trim(), line: i + 1, isBlock: false });
      }
    }
    return comments;
  }

  private getLeadingComments(lines: string[], lineIdx: number, language: Language): string[] {
    const comments: string[] = [];
    const prefix = this.getLineCommentPrefix(language);
    const blockStart = this.getBlockCommentStart(language);

    for (let i = lineIdx - 1; i >= 0; i--) {
      const line = lines[i]!.trim();
      if (!line) break; // Empty line breaks association
      if (prefix && line.startsWith(prefix)) {
        comments.unshift(line.slice(prefix.length).trim());
      } else if (blockStart && (line.startsWith("*") || line.startsWith(blockStart) || line.endsWith("*/"))) {
        comments.unshift(line.replace(/^[\/*\s]+|[\/*\s]+$/g, "").trim());
      } else {
        break;
      }
    }
    return comments;
  }

  // ─── Language-specific patterns ───────────────────────────────────────────

  private getFunctionPatterns(language: Language): Array<{ regex: RegExp; nameGroup: number; paramsGroup: number; returnGroup: number }> {
    switch (language) {
      case "python":
        return [{ regex: /^\s*(?:async\s+)?def\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*(\S+))?/, nameGroup: 1, paramsGroup: 2, returnGroup: 3 }];
      case "java":
      case "csharp":
        return [{ regex: /^\s*(?:public|private|protected|static|async|override|abstract|virtual|\s)*\s*([\w<>,\s\[\]?]+?)\s+(\w+)\s*\(([^)]*)\)/, nameGroup: 2, paramsGroup: 3, returnGroup: 1 }];
      case "go":
        return [{ regex: /^func\s+(?:\([^)]*\)\s+)?(\w+)\s*\(([^)]*)\)(?:\s+(\S+))?/, nameGroup: 1, paramsGroup: 2, returnGroup: 3 }];
      case "rust":
        return [{ regex: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*(\S+))?/, nameGroup: 1, paramsGroup: 2, returnGroup: 3 }];
      case "kotlin":
        return [{ regex: /^\s*(?:fun|suspend\s+fun|private\s+fun|override\s+fun)\s+(\w+)\s*\(([^)]*)\)(?:\s*:\s*(\S+))?/, nameGroup: 1, paramsGroup: 2, returnGroup: 3 }];
      case "c":
      case "cpp":
        return [{ regex: /^\s*(?:static\s+|inline\s+|virtual\s+)*(\w[\w:*&<> ]*?)\s+(\w+)\s*\(([^)]*)\)/, nameGroup: 2, paramsGroup: 3, returnGroup: 1 }];
      default:
        return [];
    }
  }

  private getClassPattern(language: Language): { regex: RegExp; nameGroup: number; extendsGroup: number } | null {
    switch (language) {
      case "python":
        return { regex: /^\s*class\s+(\w+)(?:\(([^)]*)\))?/, nameGroup: 1, extendsGroup: 2 };
      case "java":
      case "csharp":
        return { regex: /^\s*(?:public|private|abstract|sealed|\s)*class\s+(\w+)(?:\s+extends\s+(\w+))?/, nameGroup: 1, extendsGroup: 2 };
      case "kotlin":
        return { regex: /^\s*(?:data\s+|abstract\s+|open\s+)?class\s+(\w+)(?:\s*:\s*(\w+))?/, nameGroup: 1, extendsGroup: 2 };
      case "cpp":
        return { regex: /^\s*(?:class|struct)\s+(\w+)(?:\s*:\s*(?:public|private|protected)\s+(\w+))?/, nameGroup: 1, extendsGroup: 2 };
      case "rust":
        return { regex: /^\s*(?:pub\s+)?struct\s+(\w+)/, nameGroup: 1, extendsGroup: -1 };
      case "go":
        return { regex: /^type\s+(\w+)\s+struct/, nameGroup: 1, extendsGroup: -1 };
      default:
        return null;
    }
  }

  private getImportPatterns(language: Language): Array<{ regex: RegExp; sourceGroup: number; namesGroup: number }> {
    switch (language) {
      case "python":
        return [
          { regex: /^\s*from\s+(\S+)\s+import\s+(.+)/, sourceGroup: 1, namesGroup: 2 },
          { regex: /^\s*import\s+(\S+)/, sourceGroup: 1, namesGroup: 1 },
        ];
      case "java":
      case "kotlin":
        return [{ regex: /^\s*import\s+([\w.]+)(?:\.\*)?/, sourceGroup: 1, namesGroup: 1 }];
      case "go":
        return [{ regex: /^\s*"([^"]+)"/, sourceGroup: 1, namesGroup: 1 }];
      case "rust":
        return [{ regex: /^\s*use\s+([\w:]+)(?:::\{([^}]+)\})?/, sourceGroup: 1, namesGroup: 2 }];
      case "c":
      case "cpp":
        return [{ regex: /^\s*#include\s*[<"]([^>"]+)[>"]/, sourceGroup: 1, namesGroup: 1 }];
      case "csharp":
        return [{ regex: /^\s*using\s+([\w.]+)/, sourceGroup: 1, namesGroup: 1 }];
      default:
        return [];
    }
  }

  private isExported(line: string, language: Language): boolean {
    switch (language) {
      case "python": return !line.trim().startsWith("_");
      case "java": case "csharp": case "kotlin": return line.includes("public");
      case "go": return /^func\s+(?:\([^)]*\)\s+)?[A-Z]/.test(line) || /^type\s+[A-Z]/.test(line);
      case "rust": return line.includes("pub ");
      case "c": case "cpp": return !line.includes("static ");
      default: return false;
    }
  }

  private getLineCommentPrefix(language: Language): string {
    switch (language) {
      case "python": return "#";
      default: return "//";
    }
  }

  private getBlockCommentStart(language: Language): string {
    switch (language) {
      case "python": return '"""';
      default: return "/*";
    }
  }

  private getBlockCommentEnd(language: Language): string {
    switch (language) {
      case "python": return '"""';
      default: return "*/";
    }
  }

  private parseParams(paramsStr: string, language: Language): Param[] {
    if (!paramsStr.trim()) return [];
    return paramsStr.split(",").map((p) => {
      const trimmed = p.trim();
      if (!trimmed || trimmed === "self" || trimmed === "this") return null;

      // Language-specific param parsing
      switch (language) {
        case "python": {
          const [name, type] = trimmed.split(":").map((s) => s.trim());
          return { name: name ?? trimmed, type: type ?? "any", optional: trimmed.includes("=") };
        }
        case "java": case "csharp": case "kotlin": {
          const parts = trimmed.split(/\s+/);
          const name = parts[parts.length - 1] ?? trimmed;
          const type = parts.slice(0, -1).join(" ") || "any";
          return { name, type, optional: trimmed.includes("?") };
        }
        case "go": {
          const parts = trimmed.split(/\s+/);
          return { name: parts[0] ?? trimmed, type: parts.slice(1).join(" ") || "any", optional: false };
        }
        case "rust": {
          const [name, type] = trimmed.split(":").map((s) => s.trim());
          return { name: name ?? trimmed, type: type ?? "any", optional: false };
        }
        default: {
          const parts = trimmed.split(/\s+/);
          const name = parts[parts.length - 1] ?? trimmed;
          const type = parts.slice(0, -1).join(" ") || "any";
          return { name, type, optional: false };
        }
      }
    }).filter((p): p is Param => p !== null);
  }

  private detectLanguage(ext: string): Language {
    const map: Record<string, Language> = {
      py: "python", pyw: "python",
      java: "java",
      go: "go",
      rs: "rust",
      c: "c", h: "c",
      cpp: "cpp", hpp: "cpp", cc: "cpp", cxx: "cpp",
      cs: "csharp",
      kt: "kotlin", kts: "kotlin",
    };
    return map[ext] ?? "unknown";
  }
}
