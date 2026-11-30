import type { KnowledgeNode, Language } from "../models/index.js";
import { renderDocComment, shortName } from "./render.js";

interface Insertion {
  /** 0-based line index; lines are inserted before this index. */
  index: number;
  lines: string[];
  isFileHeader: boolean;
}

/** How far below `source.startLine` the declaration line may sit (decorators, annotations). */
const DECL_SEARCH_WINDOW = 30;

/**
 * Insert native doc comments for `nodes` (all belonging to one file) into `source`.
 * Pure: no I/O. Nodes that already have a doc comment are skipped; nodes whose
 * declaration can't be located at the recorded position are ignored.
 */
export function applyDocsToSource(
  source: string,
  language: Language,
  nodes: KnowledgeNode[],
): { source: string; documented: number; skipped: number } {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lines = source.split(/\r?\n/);
  const insertions: Insertion[] = [];
  let skipped = 0;

  for (const node of nodes) {
    if (node.doc.generatedBy !== "llm" || !node.doc.summary.trim()) continue;

    const ins = node.level === "file"
      ? planFileHeader(lines, language, node)
      : language === "python"
        ? planPythonDocstring(lines, node)
        : planAboveComment(lines, language, node);

    if (ins === "exists") skipped++;
    else if (ins) insertions.push(ins);
  }

  // Bottom-up so earlier indices stay valid. At equal index, the file header is
  // spliced last so it ends up above the symbol's doc.
  insertions.sort((a, b) => b.index - a.index || Number(a.isFileHeader) - Number(b.isFileHeader));
  for (const ins of insertions) lines.splice(ins.index, 0, ...ins.lines);

  return { source: lines.join(eol), documented: insertions.length, skipped };
}

// ─── Above-declaration comments (all languages except Python) ────────────────

function planAboveComment(lines: string[], language: Language, node: KnowledgeNode): Insertion | "exists" | null {
  if (!node.source) return null;
  const decl = findDeclLine(lines, node, (l) => new RegExp(`\\b${escapeRe(shortName(node.name))}\\b`).test(l));
  if (decl === -1) return null;

  // Walk up over decorators / annotations / attributes so the doc sits above them.
  let top = decl;
  for (let j = decl - 1; j >= 0; ) {
    if (isDecorator(lines[j]!, language)) {
      top = j;
      j--;
      continue;
    }
    const start = findMultilineDecoratorStart(lines, j, language);
    if (start === -1) break;
    top = start;
    j = start - 1;
  }

  for (let k = top; k < decl; k++) {
    if (isCommentLine(lines[k]!, language)) return "exists";
  }
  if (top > 0 && isCommentLine(lines[top - 1]!, language)) return "exists";

  const indent = leadingWhitespace(lines[top]!);
  return { index: top, lines: renderDocComment(node, language, indent), isFileHeader: false };
}

function isDecorator(line: string, language: Language): boolean {
  const t = line.trim();
  switch (language) {
    case "typescript":
    case "javascript":
    case "java":
    case "kotlin":
      return /^@\w/.test(t);
    case "csharp":
      return /^\[[A-Za-z_][\w.]*(\(.*\))?(\s*,\s*[A-Za-z_][\w.]*(\(.*\))?)*\]$/.test(t);
    case "rust":
      return /^#\[.*\]$/.test(t);
    case "cpp":
      return /^template\s*<.*>$/.test(t) || /^\[\[.*\]\]$/.test(t);
    default:
      return false;
  }
}

/**
 * If line `end` closes a decorator that started on an earlier line
 * (e.g. `@Foo(\n  a = 1\n)`), return the start index, else -1.
 */
function findMultilineDecoratorStart(lines: string[], end: number, language: Language): number {
  const opener = language === "rust" ? /^#\[/ : language === "csharp" ? /^\[/ : /^@\w/;
  if (language === "go" || language === "c" || language === "cpp") return -1;
  for (let k = end - 1; k >= Math.max(0, end - 8); k--) {
    const t = lines[k]!.trim();
    if (!opener.test(t)) continue;
    const span = lines.slice(k, end + 1).join("\n");
    if (bracketBalance(span) === 0 && bracketBalance(lines.slice(k, end).join("\n")) > 0) return k;
    return -1;
  }
  return -1;
}

function bracketBalance(s: string): number {
  let depth = 0;
  for (const ch of s) {
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
  }
  return depth;
}

function isCommentLine(line: string, language: Language): boolean {
  const t = line.trim();
  if (!t) return false;
  if (t.startsWith("//") || t.startsWith("/*") || t.endsWith("*/")) return true;
  if (t.startsWith("*") && !t.startsWith("*/") && language !== "go" && language !== "rust") return true;
  return false;
}

// ─── Python docstrings ───────────────────────────────────────────────────────

function planPythonDocstring(lines: string[], node: KnowledgeNode): Insertion | "exists" | null {
  if (!node.source) return null;
  const name = escapeRe(shortName(node.name));
  const declRe = node.level === "class" ? new RegExp(`^\\s*class\\s+${name}\\b`) : new RegExp(`^\\s*(async\\s+)?def\\s+${name}\\b`);
  const decl = findDeclLine(lines, node, (l) => declRe.test(l));
  if (decl === -1) return null;

  // Find the line that ends the signature: bracket depth 0 and ends with ':'.
  let depth = 0;
  let sigEnd = -1;
  for (let i = decl; i < Math.min(lines.length, decl + 50); i++) {
    const code = stripPyComment(lines[i]!).trimEnd();
    depth += bracketBalance(code);
    if (depth > 0 || code.endsWith("\\")) continue;
    // Signature complete. Anything after the final ':' means a one-liner
    // (`def f(): return 1`) with no body block to hold a docstring.
    if (code.endsWith(":")) sigEnd = i;
    break;
  }
  if (sigEnd === -1) return null;

  let body = -1;
  for (let i = sigEnd + 1; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t || t.startsWith("#")) continue;
    body = i;
    break;
  }
  if (body === -1) return null;

  const declIndent = leadingWhitespace(lines[decl]!);
  const bodyIndent = leadingWhitespace(lines[body]!);
  if (bodyIndent.length <= declIndent.length) return null;
  if (isPyStringStart(lines[body]!)) return "exists";

  return { index: sigEnd + 1, lines: renderDocComment(node, "python", bodyIndent), isFileHeader: false };
}

function isPyStringStart(line: string): boolean {
  return /^\s*[rRbBuUfF]{0,2}("""|'''|"|')/.test(line);
}

function stripPyComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return line.slice(0, i);
    }
  }
  return line;
}

// ─── File headers ────────────────────────────────────────────────────────────

function planFileHeader(lines: string[], language: Language, node: KnowledgeNode): Insertion | "exists" | null {
  let index = 0;
  if (lines[0]?.startsWith("#!")) index = 1;
  if (language === "python" && /^#.*coding[:=]/.test(lines[index] ?? "")) index++;

  let first = index;
  while (first < lines.length && !lines[first]!.trim()) first++;
  if (first >= lines.length) return null;

  const t = lines[first]!.trim();
  if (language === "python" ? isPyStringStart(t) || t.startsWith("#") : t.startsWith("//") || t.startsWith("/*")) {
    return "exists";
  }

  const header = renderDocComment(node, language, "");
  if (header.length === 0) return null;
  // Go: keep a blank line so the header isn't treated as the package doc.
  return { index, lines: [...header, ""], isFileHeader: true };
}

// ─── Shared ──────────────────────────────────────────────────────────────────

function findDeclLine(lines: string[], node: KnowledgeNode, matches: (line: string) => boolean): number {
  const start = node.source!.startLine - 1;
  if (start < 0 || start >= lines.length) return -1;
  const limit = Math.min(lines.length - 1, start + DECL_SEARCH_WINDOW, Math.max(start, node.source!.endLine - 1));
  for (let i = start; i <= limit; i++) {
    if (matches(lines[i]!)) return i;
  }
  return -1;
}

function leadingWhitespace(line: string): string {
  return line.match(/^\s*/)?.[0] ?? "";
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
