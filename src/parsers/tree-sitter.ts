import { createRequire } from "node:module";
import path from "node:path";
import type Parser from "web-tree-sitter";
import type { Language, LanguageParser, Param, ParsedClass, ParsedComment, ParsedExport, ParsedFile, ParsedFunction, ParsedImport } from "../models/index.js";
import { RegexParser } from "./regex.js";

type Node = Parser.SyntaxNode;

/** Grammar file names shipped by tree-sitter-wasms (out/tree-sitter-<name>.wasm). */
const GRAMMARS: Partial<Record<Language, string>> = {
  python: "python",
  java: "java",
  kotlin: "kotlin",
  go: "go",
  rust: "rust",
  c: "c",
  cpp: "cpp",
  csharp: "c_sharp",
};

const EXTENSIONS: Record<string, Language> = {
  py: "python", pyw: "python",
  java: "java",
  kt: "kotlin", kts: "kotlin",
  go: "go",
  rs: "rust",
  c: "c", h: "c",
  cpp: "cpp", hpp: "cpp", cc: "cpp", cxx: "cpp", hh: "cpp", hxx: "cpp",
  cs: "csharp",
};

const MAX_BODY_LINES = 500;

const FUNCTION_TYPES: Partial<Record<Language, string[]>> = {
  python: ["function_definition"],
  java: ["method_declaration", "constructor_declaration"],
  kotlin: ["function_declaration"],
  go: ["function_declaration", "method_declaration"],
  rust: ["function_item", "function_signature_item"],
  c: ["function_definition"],
  cpp: ["function_definition"],
  csharp: ["method_declaration", "constructor_declaration"],
};

const CLASS_TYPES: Partial<Record<Language, string[]>> = {
  python: ["class_definition"],
  java: ["class_declaration", "interface_declaration", "enum_declaration", "record_declaration"],
  kotlin: ["class_declaration", "object_declaration"],
  go: ["type_spec"],
  rust: ["struct_item", "enum_item", "trait_item", "union_item"],
  c: ["struct_specifier"],
  cpp: ["class_specifier", "struct_specifier"],
  csharp: ["class_declaration", "interface_declaration", "struct_declaration", "enum_declaration", "record_declaration"],
};

/** Nodes whose children should be walked as if they were at the current scope. */
const CONTAINER_TYPES = new Set([
  "decorated_definition", // python
  "namespace_definition", "declaration_list", "template_declaration", "linkage_specification", // c++
  "namespace_declaration", "file_scoped_namespace_declaration", // c#
  "type_declaration", // go
  "type_definition", "declaration", // c/c++ (struct inside typedef / declaration)
]);

const CALL_TYPES: Partial<Record<Language, string[]>> = {
  python: ["call"],
  java: ["method_invocation"],
  kotlin: ["call_expression"],
  go: ["call_expression"],
  rust: ["call_expression"],
  c: ["call_expression"],
  cpp: ["call_expression"],
  csharp: ["invocation_expression"],
};

const COMMENT_TYPES = ["comment", "line_comment", "block_comment", "multiline_comment"];

// ─── Runtime (lazy, cached) ──────────────────────────────────────────────────

let parserModule: typeof Parser | null = null;
let initPromise: Promise<typeof Parser | null> | null = null;
const languageCache = new Map<string, Promise<Parser.Language>>();
let warnedFallback = false;

function grammarDir(): string {
  const require = createRequire(import.meta.url);
  return path.join(path.dirname(require.resolve("tree-sitter-wasms/package.json")), "out");
}

async function initRuntime(): Promise<typeof Parser | null> {
  if (!initPromise) {
    initPromise = (async () => {
      const mod = (await import("web-tree-sitter")) as unknown as { default?: typeof Parser } & typeof Parser;
      const P = mod.default ?? mod;
      await P.init();
      parserModule = P;
      return P;
    })();
  }
  return initPromise;
}

async function loadLanguage(P: typeof Parser, grammar: string): Promise<Parser.Language> {
  let lang = languageCache.get(grammar);
  if (!lang) {
    lang = P.Language.load(path.join(grammarDir(), `tree-sitter-${grammar}.wasm`));
    languageCache.set(grammar, lang);
  }
  return lang;
}

/**
 * Tree-sitter based parser for all non-TypeScript languages.
 * Uses web-tree-sitter (WASM) with grammars from tree-sitter-wasms.
 * Falls back to the regex parser if tree-sitter cannot be initialised or fails.
 */
export class TreeSitterParser implements LanguageParser {
  languages: Language[] = ["python", "java", "go", "rust", "c", "cpp", "csharp", "kotlin"];

  private regex = new RegexParser();

  async parse(filePath: string, source: string): Promise<ParsedFile> {
    const ext = filePath.split(".").pop()?.toLowerCase() ?? "";
    const language = EXTENSIONS[ext] ?? "unknown";
    const grammar = GRAMMARS[language];

    if (grammar) {
      try {
        const P = parserModule ?? (await initRuntime());
        if (P) {
          const parser = new P();
          try {
            parser.setLanguage(await loadLanguage(P, grammar));
            const tree = parser.parse(source);
            try {
              return new Extractor(filePath, source, language, tree.rootNode).run();
            } finally {
              tree.delete();
            }
          } finally {
            parser.delete();
          }
        }
      } catch (error) {
        if (!warnedFallback) {
          warnedFallback = true;
          console.error(`⚠️  tree-sitter unavailable or failed (${error instanceof Error ? error.message : String(error)}); using regex parser fallback.`);
        }
      }
    }

    return this.regex.parse(filePath, source);
  }
}

// ─── Extraction ──────────────────────────────────────────────────────────────

class Extractor {
  private lines: string[];
  private functions: ParsedFunction[] = [];
  private classes: ParsedClass[] = [];
  private classByName = new Map<string, ParsedClass>();

  constructor(
    private filePath: string,
    source: string,
    private language: Language,
    private root: Node,
  ) {
    this.lines = source.split("\n");
  }

  run(): ParsedFile {
    this.walk(this.root, null);
    const exports: ParsedExport[] = [
      ...this.functions.filter((f) => f.isExported).map((f) => ({ name: f.name, kind: "function" as const })),
      ...this.classes.filter((c) => c.isExported).map((c) => ({ name: c.name, kind: "class" as const })),
    ];
    return {
      path: this.filePath,
      language: this.language,
      functions: this.functions,
      classes: this.classes,
      imports: this.extractImports(),
      exports,
      comments: this.extractComments(),
    };
  }

  // ─── Tree walk ─────────────────────────────────────────────────────────────

  private walk(node: Node, owner: ParsedClass | null): void {
    const fnTypes = FUNCTION_TYPES[this.language] ?? [];
    const clsTypes = CLASS_TYPES[this.language] ?? [];

    for (const child of node.namedChildren) {
      if (clsTypes.includes(child.type) && this.isClassNode(child)) {
        const cls = this.buildClass(child);
        if (!cls) continue;
        const body = this.classBody(child);
        if (body) this.walk(body, cls);
      } else if (fnTypes.includes(child.type)) {
        this.addFunction(child, owner);
      } else if (this.language === "cpp" && child.type === "field_declaration" && owner && this.findFunctionDeclarator(child)) {
        // Method declared in class body, defined elsewhere
        this.addFunction(child, owner);
      } else if (this.language === "rust" && child.type === "impl_item") {
        this.walkRustImpl(child);
      } else if (CONTAINER_TYPES.has(child.type)) {
        this.walk(child, owner);
      } else if (child.type === "body" || child.type === "class_body" || child.type === "enum_class_body") {
        this.walk(child, owner);
      }
    }
  }

  private walkRustImpl(node: Node): void {
    const typeNode = node.childForFieldName("type");
    if (!typeNode) return;
    const name = this.baseTypeName(typeNode);
    const cls = this.getOrCreateClass(name, node);
    const trait = node.childForFieldName("trait");
    if (trait) {
      cls.implements = [...(cls.implements ?? []), trait.text];
    }
    const body = node.childForFieldName("body");
    if (body) this.walk(body, cls);
  }

  private addFunction(node: Node, owner: ParsedClass | null): void {
    const fn = this.buildFunction(node);
    if (!fn) return;

    let target = owner;
    if (!target) {
      const receiver = this.receiverType(node);
      if (receiver) target = this.getOrCreateClass(receiver, node);
    }

    if (target) {
      // Replace a body-less declaration (C++ header-style) with its definition
      const idx = target.methods.findIndex((m) => m.name === fn.name && m.startLine === m.endLine && !m.body.includes("{"));
      if (idx >= 0 && fn.body.includes("{")) target.methods[idx] = fn;
      else target.methods.push(fn);
    } else {
      this.functions.push(fn);
    }
  }

  /** Go method receiver / C++ out-of-class `Foo::bar` definition → owning type name. */
  private receiverType(node: Node): string | null {
    if (this.language === "go" && node.type === "method_declaration") {
      const receiver = node.childForFieldName("receiver");
      const param = receiver?.namedChildren.find((c) => c.type === "parameter_declaration");
      const type = param?.childForFieldName("type");
      return type ? this.baseTypeName(type) : null;
    }
    if (this.language === "cpp") {
      const decl = this.findFunctionDeclarator(node);
      const inner = decl?.childForFieldName("declarator");
      if (inner?.type === "qualified_identifier") {
        const scope = inner.childForFieldName("scope");
        if (scope) return this.baseTypeName(scope);
      }
    }
    return null;
  }

  private getOrCreateClass(name: string, node: Node): ParsedClass {
    const existing = this.classByName.get(name);
    if (existing) return existing;
    const cls: ParsedClass = {
      name,
      methods: [],
      properties: [],
      startLine: this.startLine(node),
      endLine: this.endLine(node),
      comments: this.leadingComments(node),
      isExported: this.isExportedName(name, node),
    };
    this.classes.push(cls);
    this.classByName.set(name, cls);
    return cls;
  }

  // ─── Classes ───────────────────────────────────────────────────────────────

  private isClassNode(node: Node): boolean {
    switch (this.language) {
      case "go": {
        const t = node.childForFieldName("type")?.type;
        return t === "struct_type" || t === "interface_type";
      }
      case "c":
      case "cpp":
        // Only struct/class definitions with a body, not `struct Foo x;` references
        return node.childForFieldName("body") !== null;
      default:
        return true;
    }
  }

  private classBody(node: Node): Node | null {
    if (this.language === "kotlin") {
      return node.namedChildren.find((c) => c.type === "class_body" || c.type === "enum_class_body") ?? null;
    }
    if (this.language === "go") return null;
    return node.childForFieldName("body");
  }

  private buildClass(node: Node): ParsedClass | null {
    const name = this.className(node);
    if (!name) return null;

    const { extendsName, implementsNames } = this.classHeritage(node);
    const existing = this.classByName.get(name);
    const cls: ParsedClass = existing ?? {
      name,
      methods: [],
      properties: [],
      startLine: this.startLine(node),
      endLine: this.endLine(node),
      comments: [],
      isExported: true,
    };

    cls.startLine = this.startLine(node);
    cls.endLine = this.endLine(node);
    cls.extends = extendsName ?? cls.extends;
    if (implementsNames.length) cls.implements = [...(cls.implements ?? []), ...implementsNames];
    cls.comments = this.leadingComments(node);
    if (this.language === "python") {
      const doc = this.pythonDocstring(node.childForFieldName("body"));
      if (doc) cls.comments.push(doc);
    }
    cls.properties = this.classProperties(node);
    cls.isExported = this.isExportedName(name, node);

    if (!existing) {
      this.classes.push(cls);
      this.classByName.set(name, cls);
    }
    return cls;
  }

  private className(node: Node): string | null {
    if (this.language === "kotlin") {
      return node.namedChildren.find((c) => c.type === "type_identifier" || c.type === "simple_identifier")?.text ?? null;
    }
    let name = node.childForFieldName("name")?.text ?? null;
    // C: `typedef struct { ... } Name;`
    if (!name && (this.language === "c" || this.language === "cpp") && node.parent?.type === "type_definition") {
      name = node.parent.childForFieldName("declarator")?.text ?? null;
    }
    return name;
  }

  private classHeritage(node: Node): { extendsName?: string; implementsNames: string[] } {
    const implementsNames: string[] = [];
    let extendsName: string | undefined;

    switch (this.language) {
      case "python": {
        const supers = node.childForFieldName("superclasses");
        const names = supers?.namedChildren.filter((c) => c.type !== "keyword_argument").map((c) => c.text) ?? [];
        extendsName = names[0];
        implementsNames.push(...names.slice(1));
        break;
      }
      case "java": {
        const sup = node.childForFieldName("superclass");
        if (sup) extendsName = sup.namedChildren[0]?.text ?? sup.text.replace(/^extends\s+/, "");
        const ifaces = node.childForFieldName("interfaces") ?? node.namedChildren.find((c) => c.type === "super_interfaces" || c.type === "extends_interfaces");
        const list = ifaces?.namedChildren.find((c) => c.type === "type_list") ?? ifaces;
        if (list) implementsNames.push(...list.namedChildren.map((c) => c.text));
        break;
      }
      case "csharp": {
        const bases = node.namedChildren.find((c) => c.type === "base_list");
        const names = bases?.namedChildren.map((c) => c.text) ?? [];
        extendsName = names[0];
        implementsNames.push(...names.slice(1));
        break;
      }
      case "kotlin": {
        const delegations = node.namedChildren.filter((c) => c.type === "delegation_specifier");
        const names = delegations.map((d) => d.text.replace(/\(.*\)$/s, ""));
        extendsName = names[0];
        implementsNames.push(...names.slice(1));
        break;
      }
      case "cpp": {
        const bases = node.namedChildren.find((c) => c.type === "base_class_clause");
        const names = bases?.namedChildren.filter((c) => c.type !== "access_specifier").map((c) => c.text) ?? [];
        extendsName = names[0];
        implementsNames.push(...names.slice(1));
        break;
      }
    }
    return { extendsName, implementsNames };
  }

  private classProperties(node: Node): Param[] {
    const props: Param[] = [];
    switch (this.language) {
      case "java":
      case "csharp": {
        for (const field of this.classBody(node)?.namedChildren ?? []) {
          if (field.type === "field_declaration") {
            const varDecl = field.namedChildren.find((c) => c.type === "variable_declaration") ?? field;
            const type = varDecl.childForFieldName("type")?.text ?? "unknown";
            const declarators = varDecl.namedChildren.filter((c) => c.type === "variable_declarator");
            for (const d of declarators) {
              const name = d.childForFieldName("name")?.text ?? d.namedChildren.find((c) => c.type === "identifier")?.text ?? d.text;
              props.push({ name, type, optional: false });
            }
          } else if (field.type === "property_declaration") {
            props.push({ name: field.childForFieldName("name")?.text ?? "", type: field.childForFieldName("type")?.text ?? "unknown", optional: false });
          }
        }
        break;
      }
      case "kotlin": {
        const ctor = node.namedChildren.find((c) => c.type === "primary_constructor");
        for (const p of ctor?.namedChildren.filter((c) => c.type === "class_parameter") ?? []) {
          if (!p.namedChildren.some((c) => c.type === "binding_pattern_kind")) continue;
          const name = p.namedChildren.find((c) => c.type === "simple_identifier")?.text ?? "";
          const type = p.namedChildren.find((c) => c.type.endsWith("_type"))?.text ?? "unknown";
          props.push({ name, type, optional: type.endsWith("?") });
        }
        for (const prop of this.classBody(node)?.namedChildren.filter((c) => c.type === "property_declaration") ?? []) {
          const decl = prop.namedChildren.find((c) => c.type === "variable_declaration");
          const name = decl?.namedChildren.find((c) => c.type === "simple_identifier")?.text ?? "";
          const type = decl?.namedChildren.find((c) => c.type.endsWith("_type"))?.text ?? "unknown";
          if (name) props.push({ name, type, optional: type.endsWith("?") });
        }
        break;
      }
      case "go": {
        const struct = node.childForFieldName("type");
        const list = struct?.namedChildren.find((c) => c.type === "field_declaration_list");
        for (const f of list?.namedChildren.filter((c) => c.type === "field_declaration") ?? []) {
          const type = f.childForFieldName("type")?.text ?? "unknown";
          const names = f.childrenForFieldName("name");
          if (names.length === 0) props.push({ name: type, type, optional: false }); // embedded
          for (const n of names) props.push({ name: n.text, type, optional: false });
        }
        break;
      }
      case "rust": {
        const body = node.childForFieldName("body");
        for (const f of body?.namedChildren.filter((c) => c.type === "field_declaration") ?? []) {
          props.push({ name: f.childForFieldName("name")?.text ?? "", type: f.childForFieldName("type")?.text ?? "unknown", optional: false });
        }
        break;
      }
      case "c":
      case "cpp": {
        const body = node.childForFieldName("body");
        for (const f of body?.namedChildren.filter((c) => c.type === "field_declaration") ?? []) {
          if (this.findFunctionDeclarator(f)) continue;
          const type = f.childForFieldName("type")?.text ?? "unknown";
          for (const d of f.childrenForFieldName("declarator")) {
            props.push({ name: this.innermostName(d) ?? d.text, type, optional: false });
          }
        }
        break;
      }
    }
    return props;
  }

  // ─── Functions ─────────────────────────────────────────────────────────────

  private buildFunction(node: Node): ParsedFunction | null {
    const name = this.functionName(node);
    if (!name) return null;

    const startLine = this.startLine(node);
    const endLine = this.endLine(node);
    const comments = this.leadingComments(node);
    if (this.language === "python") {
      const doc = this.pythonDocstring(node.childForFieldName("body"));
      if (doc) comments.push(doc);
    }

    return {
      name,
      params: this.functionParams(node),
      returnType: this.returnType(node, name) || "void",
      startLine,
      endLine,
      body: truncateBody(node.text),
      comments,
      isAsync: this.isAsync(node),
      isExported: this.isExportedName(name, node),
      calls: this.collectCalls(node),
    };
  }

  private functionName(node: Node): string | null {
    if (this.language === "kotlin") {
      return node.namedChildren.find((c) => c.type === "simple_identifier")?.text ?? null;
    }
    if (this.language === "c" || this.language === "cpp") {
      const decl = this.findFunctionDeclarator(node);
      const inner = decl?.childForFieldName("declarator");
      if (!inner) return null;
      if (inner.type === "qualified_identifier") {
        return this.innermostName(inner.childForFieldName("name") ?? inner);
      }
      return inner.text;
    }
    return node.childForFieldName("name")?.text ?? null;
  }

  /** C/C++: walk through pointer/reference declarators to the function_declarator. */
  private findFunctionDeclarator(node: Node): Node | null {
    let decl = node.childForFieldName("declarator");
    for (let depth = 0; decl && depth < 6; depth++) {
      if (decl.type === "function_declarator") return decl;
      decl = decl.childForFieldName("declarator") ?? decl.namedChildren.find((c) => c.type.endsWith("declarator")) ?? null;
    }
    return null;
  }

  private innermostName(node: Node): string | null {
    if (/identifier$|_name$/.test(node.type) && node.namedChildCount === 0) return node.text;
    const field = node.childForFieldName("name") ?? node.childForFieldName("declarator");
    if (field) return this.innermostName(field);
    const last = node.namedChildren[node.namedChildren.length - 1];
    return last ? this.innermostName(last) : node.text;
  }

  private paramsNode(node: Node): Node | null {
    switch (this.language) {
      case "kotlin":
        return node.namedChildren.find((c) => c.type === "function_value_parameters") ?? null;
      case "c":
      case "cpp":
        return this.findFunctionDeclarator(node)?.childForFieldName("parameters") ?? null;
      default:
        return node.childForFieldName("parameters");
    }
  }

  private functionParams(node: Node): Param[] {
    const list = this.paramsNode(node);
    if (!list) return [];
    const params: Param[] = [];

    for (const p of list.namedChildren) {
      if (COMMENT_TYPES.includes(p.type)) continue;
      switch (this.language) {
        case "python": {
          if (p.type === "identifier") {
            if (p.text !== "self" && p.text !== "cls") params.push({ name: p.text, type: "any", optional: false });
          } else if (p.type === "typed_parameter") {
            const name = p.namedChildren.find((c) => c.type === "identifier")?.text ?? p.namedChildren[0]?.text ?? p.text;
            if (name === "self" || name === "cls") break;
            params.push({ name, type: p.childForFieldName("type")?.text ?? "any", optional: false });
          } else if (p.type === "default_parameter" || p.type === "typed_default_parameter") {
            params.push({ name: p.childForFieldName("name")?.text ?? p.text, type: p.childForFieldName("type")?.text ?? "any", optional: true });
          } else if (p.type === "list_splat_pattern" || p.type === "dictionary_splat_pattern") {
            params.push({ name: p.text, type: "any", optional: true });
          }
          break;
        }
        case "java":
        case "csharp": {
          if (p.type === "formal_parameter" || p.type === "parameter" || p.type === "spread_parameter") {
            const name = p.childForFieldName("name")?.text ?? p.namedChildren[p.namedChildren.length - 1]?.text ?? p.text;
            const type = p.childForFieldName("type")?.text ?? p.namedChildren[0]?.text ?? "any";
            params.push({ name, type, optional: p.text.includes("=") });
          }
          break;
        }
        case "kotlin": {
          if (p.type === "parameter") {
            const name = p.namedChildren.find((c) => c.type === "simple_identifier")?.text ?? p.text;
            const type = p.namedChildren.find((c) => c.type !== "simple_identifier" && c.type !== "modifiers")?.text ?? "any";
            params.push({ name, type, optional: type.endsWith("?") });
          }
          break;
        }
        case "go": {
          if (p.type === "parameter_declaration" || p.type === "variadic_parameter_declaration") {
            const type = p.childForFieldName("type")?.text ?? "any";
            const names = p.childrenForFieldName("name");
            if (names.length === 0) params.push({ name: "_", type, optional: false });
            for (const n of names) params.push({ name: n.text, type: p.type.startsWith("variadic") ? `...${type}` : type, optional: false });
          }
          break;
        }
        case "rust": {
          if (p.type === "parameter") {
            params.push({ name: p.childForFieldName("pattern")?.text ?? p.text, type: p.childForFieldName("type")?.text ?? "any", optional: false });
          }
          break;
        }
        case "c":
        case "cpp": {
          if (p.type === "parameter_declaration" || p.type === "optional_parameter_declaration") {
            const typeText = p.childForFieldName("type")?.text ?? "";
            const decl = p.childForFieldName("declarator");
            const name = decl ? this.innermostName(decl) ?? decl.text : "";
            const declText = decl?.text ?? "";
            const pointer = name ? declText.replace(name, "").replace(/=.*$/s, "").trim() : "";
            const qualifiers = p.namedChildren.filter((c) => c.type === "type_qualifier").map((c) => c.text).join(" ");
            const type = [qualifiers, typeText + pointer].filter(Boolean).join(" ");
            if (!name && typeText === "void") break;
            params.push({ name: name || "_", type: type || "any", optional: p.type === "optional_parameter_declaration" });
          } else if (p.type === "variadic_parameter") {
            params.push({ name: "...", type: "variadic", optional: true });
          }
          break;
        }
      }
    }
    return params;
  }

  private returnType(node: Node, name: string): string {
    switch (this.language) {
      case "python":
      case "rust":
        return node.childForFieldName("return_type")?.text ?? "";
      case "go":
        return node.childForFieldName("result")?.text ?? "";
      case "java":
      case "csharp":
        if (node.type === "constructor_declaration") return name;
        return node.childForFieldName("type")?.text ?? node.childForFieldName("returns")?.text ?? "";
      case "kotlin": {
        const kids = node.namedChildren;
        const paramsIdx = kids.findIndex((c) => c.type === "function_value_parameters");
        const ret = kids.slice(paramsIdx + 1).find((c) => c.type.endsWith("_type") || c.type === "user_type");
        return ret?.text ?? (kids.some((c) => c.type === "function_body") ? "Unit" : "");
      }
      case "c":
      case "cpp": {
        const type = node.childForFieldName("type")?.text ?? "";
        // pointer_declarator wrapping the function_declarator → pointer return type
        const decl = node.childForFieldName("declarator");
        const stars = decl && decl.type !== "function_declarator" ? decl.text.slice(0, decl.text.indexOf(this.findFunctionDeclarator(node)?.text ?? "")).trim() : "";
        return (type + stars).trim();
      }
      default:
        return "";
    }
  }

  private isAsync(node: Node): boolean {
    switch (this.language) {
      case "python":
        return node.children.some((c) => c.type === "async");
      case "csharp":
        return node.namedChildren.some((c) => c.type === "modifier" && c.text === "async");
      case "kotlin":
        return this.modifierTexts(node).includes("suspend");
      case "rust":
        return node.namedChildren.some((c) => c.type === "function_modifiers" && c.text.includes("async"));
      default:
        return false;
    }
  }

  private modifierTexts(node: Node): string[] {
    const mods = node.namedChildren.filter((c) => c.type === "modifiers" || c.type === "modifier");
    return mods.flatMap((m) => m.text.split(/\s+/));
  }

  private isExportedName(name: string, node: Node): boolean {
    switch (this.language) {
      case "python":
        return !name.startsWith("_");
      case "go":
        return /^[A-Z]/.test(name);
      case "rust":
        return node.namedChildren.some((c) => c.type === "visibility_modifier");
      case "java":
      case "csharp":
      case "kotlin":
        return !this.modifierTexts(node).some((m) => m === "private");
      case "c":
      case "cpp":
        return !node.namedChildren.some((c) => c.type === "storage_class_specifier" && c.text === "static")
          || this.language === "cpp" && node.parent?.type === "field_declaration_list";
      default:
        return false;
    }
  }

  private collectCalls(node: Node): string[] {
    const types = CALL_TYPES[this.language] ?? [];
    const body = node.childForFieldName("body") ?? node.namedChildren.find((c) => c.type === "function_body") ?? null;
    if (!body || types.length === 0) return [];

    const names = new Set<string>();
    for (const call of body.descendantsOfType(types)) {
      const name = this.calleeName(call);
      if (name) names.add(name);
    }
    return Array.from(names);
  }

  private calleeName(call: Node): string | null {
    if (this.language === "java") return call.childForFieldName("name")?.text ?? null;
    const callee = call.childForFieldName("function") ?? call.childForFieldName("expression") ?? call.namedChildren[0];
    return callee ? this.simpleName(callee) : null;
  }

  /** Final identifier of a callee expression: `this.foo.bar` → "bar", `pkg::f::<T>` → "f". */
  private simpleName(node: Node): string | null {
    if (node.namedChildCount === 0) return /^[A-Za-z_$][\w$]*$/.test(node.text) ? node.text : null;
    for (const field of ["name", "field", "attribute"]) {
      const f = node.childForFieldName(field);
      if (f) return this.simpleName(f);
    }
    if (node.type === "generic_function" || node.type === "template_function" || node.type === "generic_name") {
      const fn = node.childForFieldName("function") ?? node.namedChildren[0];
      return fn ? this.simpleName(fn) : null;
    }
    const kids = node.namedChildren.filter((c) => !/argument|type_arguments|call_suffix/.test(c.type));
    const last = kids[kids.length - 1];
    return last ? this.simpleName(last) : null;
  }

  // ─── Imports & comments ────────────────────────────────────────────────────

  private extractImports(): ParsedImport[] {
    const imports: ParsedImport[] = [];
    const add = (source: string, names: string[]) => {
      if (source) imports.push({ source, names, isDefault: names.length <= 1 });
    };

    switch (this.language) {
      case "python":
        for (const n of this.root.descendantsOfType(["import_statement", "import_from_statement"])) {
          if (n.type === "import_statement") {
            for (const name of n.childrenForFieldName("name")) {
              const mod = name.type === "aliased_import" ? name.childForFieldName("name")?.text ?? name.text : name.text;
              add(mod, [mod]);
            }
          } else {
            const mod = n.childForFieldName("module_name")?.text ?? "";
            add(mod, n.childrenForFieldName("name").map((c) => c.text));
          }
        }
        break;
      case "java":
        for (const n of this.root.descendantsOfType("import_declaration")) {
          const id = n.namedChildren.find((c) => c.type === "scoped_identifier" || c.type === "identifier");
          const src = id?.text ?? "";
          add(src, [src.split(".").pop() ?? src]);
        }
        break;
      case "kotlin":
        for (const n of this.root.descendantsOfType("import_header")) {
          const src = n.namedChildren.find((c) => c.type === "identifier")?.text ?? "";
          add(src, [src.split(".").pop() ?? src]);
        }
        break;
      case "go":
        for (const n of this.root.descendantsOfType("import_spec")) {
          const src = (n.childForFieldName("path")?.text ?? "").replace(/^["`]|["`]$/g, "");
          add(src, [src.split("/").pop() ?? src]);
        }
        break;
      case "rust":
        for (const n of this.root.descendantsOfType("use_declaration")) {
          const arg = n.childForFieldName("argument")?.text ?? "";
          const braced = arg.match(/^(.*?)::\{(.*)\}$/s);
          if (braced) add(braced[1]!, braced[2]!.split(",").map((s) => s.trim()).filter(Boolean));
          else add(arg, [arg.split("::").pop() ?? arg]);
        }
        break;
      case "c":
      case "cpp":
        for (const n of this.root.descendantsOfType("preproc_include")) {
          const src = (n.childForFieldName("path")?.text ?? "").replace(/^[<"]|[>"]$/g, "");
          add(src, [src]);
        }
        break;
      case "csharp":
        for (const n of this.root.descendantsOfType("using_directive")) {
          const id = n.namedChildren.find((c) => c.type === "qualified_name" || c.type === "identifier");
          const src = id?.text ?? "";
          add(src, [src.split(".").pop() ?? src]);
        }
        break;
    }
    return imports;
  }

  private extractComments(): ParsedComment[] {
    return this.root.descendantsOfType(COMMENT_TYPES).map((n) => ({
      text: n.text,
      line: n.startPosition.row + 1,
      isBlock: n.text.startsWith("/*") || n.endPosition.row > n.startPosition.row,
    }));
  }

  // ─── Helpers ───────────────────────────────────────────────────────────────

  private startLine(node: Node): number {
    return node.startPosition.row + 1;
  }

  /** Inclusive 1-indexed end line (nodes ending at column 0 end on the previous line). */
  private endLine(node: Node): number {
    const { row, column } = node.endPosition;
    return column === 0 && row > node.startPosition.row ? row : row + 1;
  }

  private baseTypeName(node: Node): string {
    // `*Server`, `Cache<T>`, `&mut Foo`, `ns::Foo` → base identifier
    const text = node.text.replace(/<.*>$/s, "").replace(/^[*&\s]+|mut\s+/g, "");
    return text.split(/::|\./).pop()!.trim();
  }

  /** Doc/line comments directly above a declaration (no blank line in between). */
  private leadingComments(node: Node): string[] {
    const comments: string[] = [];
    const lineComment = this.language === "python" ? "#" : "//";

    for (let i = node.startPosition.row - 1; i >= 0; i--) {
      const line = this.lines[i]!.trim();
      if (!line) break;
      if (line.startsWith("#[") || line.startsWith("@")) continue; // rust attributes / decorators above
      if (line.startsWith(lineComment)) {
        comments.unshift(line.replace(/^(\/\/\/?|#)\s?/, "").trim());
      } else if (this.language !== "python" && (line.startsWith("/*") || line.startsWith("*") || line.endsWith("*/"))) {
        comments.unshift(line.replace(/^\/\*\*?|\*\/$|^\*/g, "").trim());
      } else {
        break;
      }
    }
    return comments.filter((c) => c && !/^<\/?summary>$/.test(c)).map((c) => c.replace(/<\/?summary>/g, "").trim()).filter(Boolean);
  }

  private pythonDocstring(body: Node | null): string | null {
    const first = body?.namedChildren[0];
    if (first?.type !== "expression_statement") return null;
    const str = first.namedChildren[0];
    if (str?.type !== "string") return null;
    return str.text.replace(/^[rRuUbBfF]*("""|'''|"|')/, "").replace(/("""|'''|"|')$/, "").trim();
  }
}

function truncateBody(text: string): string {
  const lines = text.split("\n");
  if (lines.length <= MAX_BODY_LINES) return text;
  return [...lines.slice(0, 100), "// ... truncated ...", ...lines.slice(-50)].join("\n");
}
