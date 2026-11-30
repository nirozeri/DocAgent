// ─── Language & File Types ───────────────────────────────────────────────────

export type Language =
  | "typescript"
  | "javascript"
  | "python"
  | "java"
  | "kotlin"
  | "go"
  | "rust"
  | "c"
  | "cpp"
  | "csharp"
  | "unknown";

export interface FileEntry {
  path: string;
  absolutePath: string;
  language: Language;
  size: number;
}

export interface FileManifest {
  repoRoot: string;
  files: FileEntry[];
  stats: {
    total: number;
    byLanguage: Partial<Record<Language, number>>;
    totalSize: number;
  };
}

// ─── Parser Types ────────────────────────────────────────────────────────────

export interface ParsedFile {
  path: string;
  language: Language;
  functions: ParsedFunction[];
  classes: ParsedClass[];
  imports: ParsedImport[];
  exports: ParsedExport[];
  comments: ParsedComment[];
  error?: string;
}

export interface ParsedFunction {
  name: string;
  params: Param[];
  returnType: string;
  startLine: number;
  endLine: number;
  body: string;
  comments: string[];
  isAsync: boolean;
  isExported: boolean;
  /** Names of functions/methods called from the body (unresolved identifiers). */
  calls?: string[];
}

export interface ParsedClass {
  name: string;
  methods: ParsedFunction[];
  properties: Param[];
  extends?: string;
  implements?: string[];
  startLine: number;
  endLine: number;
  comments: string[];
  isExported: boolean;
}

export interface Param {
  name: string;
  type: string;
  optional: boolean;
}

export interface ParsedImport {
  source: string;
  names: string[];
  isDefault: boolean;
}

export interface ParsedExport {
  name: string;
  kind: "function" | "class" | "variable" | "type" | "interface";
}

export interface ParsedComment {
  text: string;
  line: number;
  isBlock: boolean;
}

export interface LanguageParser {
  languages: Language[];
  parse(filePath: string, source: string): Promise<ParsedFile>;
}
