import { Node, Project, SyntaxKind, VariableDeclarationKind, type SourceFile, type FunctionDeclaration, type MethodDeclaration, type ClassDeclaration, type ArrowFunction, type FunctionExpression, type VariableStatement } from "ts-morph";
import type { Language, LanguageParser, ParsedClass, ParsedComment, ParsedExport, ParsedFile, ParsedFunction, ParsedImport } from "../models/index.js";

export class TypeScriptParser implements LanguageParser {
  languages: Language[] = ["typescript", "javascript"];

  async parse(filePath: string, source: string): Promise<ParsedFile> {
    const project = new Project({ useInMemoryFileSystem: true, compilerOptions: { allowJs: true } });
    const sourceFile = project.createSourceFile(filePath, source);

    return {
      path: filePath,
      language: filePath.endsWith(".js") || filePath.endsWith(".jsx") ? "javascript" : "typescript",
      functions: this.extractFunctions(sourceFile),
      classes: this.extractClasses(sourceFile),
      imports: this.extractImports(sourceFile),
      exports: this.extractExports(sourceFile),
      comments: this.extractComments(source),
    };
  }

  private extractFunctions(sf: SourceFile): ParsedFunction[] {
    const declared = sf.getFunctions().map((fn) => this.mapFunction(fn, sf));
    return [...declared, ...this.extractVariableFunctions(sf)].sort((a, b) => a.startLine - b.startLine);
  }

  /** Top-level `const foo = () => ...` / `const foo = function () {...}` declarations. */
  private extractVariableFunctions(sf: SourceFile): ParsedFunction[] {
    const result: ParsedFunction[] = [];
    for (const stmt of sf.getVariableStatements()) {
      if (stmt.getDeclarationKind() !== VariableDeclarationKind.Const && stmt.getDeclarationKind() !== VariableDeclarationKind.Let) continue;
      for (const decl of stmt.getDeclarations()) {
        const init = decl.getInitializer();
        if (!init || !(Node.isArrowFunction(init) || Node.isFunctionExpression(init))) continue;
        result.push(this.mapVariableFunction(decl.getName(), init, stmt));
      }
    }
    return result;
  }

  private mapVariableFunction(name: string, fn: ArrowFunction | FunctionExpression, stmt: VariableStatement): ParsedFunction {
    const startLine = stmt.getStartLineNumber();
    const endLine = stmt.getEndLineNumber();
    return {
      name,
      params: fn.getParameters().map((p) => ({
        name: p.getName(),
        type: safeTypeText(() => p.getType().getText(p), "unknown"),
        optional: p.isOptional(),
      })),
      returnType: safeTypeText(() => fn.getReturnType().getText(fn), "void"),
      startLine,
      endLine,
      body: this.getBody(stmt.getText(), endLine - startLine + 1),
      comments: this.getLeadingComments(stmt.getFullText()),
      isAsync: fn.isAsync(),
      isExported: stmt.isExported(),
      calls: this.collectCalls(fn),
    };
  }

  /** Simple names of all functions/methods called within a node: `this.a.b()` → "b". */
  private collectCalls(node: Node): string[] {
    const names = new Set<string>();
    for (const call of node.getDescendantsOfKind(SyntaxKind.CallExpression)) {
      const expr = call.getExpression();
      if (Node.isIdentifier(expr)) names.add(expr.getText());
      else if (Node.isPropertyAccessExpression(expr)) names.add(expr.getName());
    }
    for (const ctor of node.getDescendantsOfKind(SyntaxKind.NewExpression)) {
      const expr = ctor.getExpression();
      if (Node.isIdentifier(expr)) names.add(expr.getText());
    }
    return Array.from(names);
  }

  private extractClasses(sf: SourceFile): ParsedClass[] {
    return sf.getClasses().map((cls) => this.mapClass(cls, sf));
  }

  private mapFunction(fn: FunctionDeclaration | MethodDeclaration, _sf: SourceFile): ParsedFunction {
    const startLine = fn.getStartLineNumber();
    const endLine = fn.getEndLineNumber();
    const body = this.getBody(fn.getText(), endLine - startLine + 1);

    return {
      name: fn.getName() ?? "(anonymous)",
      params: fn.getParameters().map((p) => ({
        name: p.getName(),
        type: safeTypeText(() => p.getType().getText(p), "unknown"),
        optional: p.isOptional(),
      })),
      returnType: safeTypeText(() => fn.getReturnType().getText(fn), "void"),
      startLine,
      endLine,
      body,
      comments: this.getLeadingComments(fn.getFullText()),
      isAsync: fn.isAsync(),
      isExported: "isExported" in fn ? (fn as FunctionDeclaration).isExported() : false,
      calls: this.collectCalls(fn),
    };
  }

  private mapClass(cls: ClassDeclaration, _sf: SourceFile): ParsedClass {
    return {
      name: cls.getName() ?? "(anonymous)",
      methods: cls.getMethods().map((m) => this.mapFunction(m, _sf)),
      properties: cls.getProperties().map((p) => ({
        name: p.getName(),
        type: safeTypeText(() => p.getType().getText(p), "unknown"),
        optional: p.hasQuestionToken(),
      })),
      extends: cls.getExtends()?.getText(),
      implements: cls.getImplements().map((i) => i.getText()),
      startLine: cls.getStartLineNumber(),
      endLine: cls.getEndLineNumber(),
      comments: this.getLeadingComments(cls.getFullText()),
      isExported: cls.isExported(),
    };
  }

  private extractImports(sf: SourceFile): ParsedImport[] {
    return sf.getImportDeclarations().map((imp) => ({
      source: imp.getModuleSpecifierValue(),
      names: imp.getNamedImports().map((n) => n.getName()),
      isDefault: imp.getDefaultImport() !== undefined,
    }));
  }

  private extractExports(sf: SourceFile): ParsedExport[] {
    const exports: ParsedExport[] = [];
    for (const fn of sf.getFunctions().filter((f) => f.isExported())) {
      exports.push({ name: fn.getName() ?? "", kind: "function" });
    }
    for (const cls of sf.getClasses().filter((c) => c.isExported())) {
      exports.push({ name: cls.getName() ?? "", kind: "class" });
    }
    for (const fn of this.extractVariableFunctions(sf).filter((f) => f.isExported)) {
      exports.push({ name: fn.name, kind: "function" });
    }
    for (const iface of sf.getInterfaces().filter((i) => i.isExported())) {
      exports.push({ name: iface.getName(), kind: "interface" });
    }
    for (const ta of sf.getTypeAliases().filter((t) => t.isExported())) {
      exports.push({ name: ta.getName(), kind: "type" });
    }
    return exports;
  }

  private extractComments(source: string): ParsedComment[] {
    const comments: ParsedComment[] = [];
    const lines = source.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (line.startsWith("//")) {
        comments.push({ text: line.slice(2).trim(), line: i + 1, isBlock: false });
      } else if (line.startsWith("/*")) {
        const blockText = line.startsWith("/**") ? line.slice(3) : line.slice(2);
        comments.push({ text: blockText.trim(), line: i + 1, isBlock: true });
      }
    }
    return comments;
  }

  private getLeadingComments(fullText: string): string[] {
    const lines = fullText.split("\n");
    const comments: string[] = [];
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
        comments.push(trimmed.replace(/\*\/$/, "").replace(/^\/\/\s?|^\/\*\*?\s?|^\*\s?/, "").trim());
      } else if (trimmed.length > 0) {
        break;
      }
    }
    return comments.filter(Boolean);
  }

  private getBody(text: string, lineCount: number): string {
    if (lineCount <= 500) return text;
    const lines = text.split("\n");
    return [...lines.slice(0, 100), "// ... truncated ...", ...lines.slice(-50)].join("\n");
  }
}

/** The type checker can throw on unusual JS (e.g. `export default function` without types). */
function safeTypeText(get: () => string | undefined, fallback: string): string {
  try {
    return get() ?? fallback;
  } catch {
    return fallback;
  }
}
