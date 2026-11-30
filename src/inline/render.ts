import type { KnowledgeNode, Language, NodeDoc } from "../models/index.js";

const MAX_WIDTH = 100;
const MIN_WRAP = 40;

/**
 * Render a node's documentation as a native doc comment for `language`.
 * Returns the comment lines, each already prefixed with `indent`.
 * For Python this is a docstring (placed inside the body by the caller).
 */
export function renderDocComment(node: KnowledgeNode, language: Language, indent: string): string[] {
  if (node.level === "file") return renderFileHeader(node.doc, language, indent);

  switch (language) {
    case "typescript":
    case "javascript":
      return jsdoc(node, indent, { paramStyle: "tsdoc", returnsTag: "@returns", brief: false, throwsTag: true });
    case "java":
      return jsdoc(node, indent, { paramStyle: "javadoc", returnsTag: "@return", brief: false, throwsTag: true });
    case "kotlin":
      return jsdoc(node, indent, { paramStyle: "javadoc", returnsTag: "@return", brief: false, throwsTag: true });
    case "c":
      return jsdoc(node, indent, { paramStyle: "javadoc", returnsTag: "@return", brief: true, throwsTag: false });
    case "cpp":
      return jsdoc(node, indent, { paramStyle: "javadoc", returnsTag: "@return", brief: true, throwsTag: true });
    case "csharp":
      return csharpDoc(node, indent);
    case "go":
      return goDoc(node, indent);
    case "rust":
      return rustDoc(node, indent);
    case "python":
      return pythonDocstring(node.doc, indent, true);
    default:
      return [];
  }
}

// ─── Block-comment styles (JSDoc / Javadoc / KDoc / Doxygen) ─────────────────

interface BlockStyle {
  paramStyle: "tsdoc" | "javadoc";
  returnsTag: string;
  brief: boolean;
  throwsTag: boolean;
}

function jsdoc(node: KnowledgeNode, indent: string, style: BlockStyle): string[] {
  const doc = node.doc;
  const width = wrapWidth(indent, " * ");
  const body: string[] = [];

  const summary = escapeBlock(doc.summary);
  body.push(...wrap(style.brief ? `@brief ${summary}` : summary, width));
  if (doc.details) {
    body.push("");
    body.push(...wrap(escapeBlock(doc.details), width));
  }

  const tags: string[] = [];
  if (isCallable(node)) {
    for (const p of doc.params ?? []) {
      if (isSelfParam(p.name)) continue;
      const text = style.paramStyle === "tsdoc" ? `@param ${p.name} - ${p.description}` : `@param ${p.name} ${p.description}`;
      tags.push(...wrap(escapeBlock(text), width, "  "));
    }
    if (doc.returns && !isVoidReturn(doc.returns)) {
      tags.push(...wrap(escapeBlock(`${style.returnsTag} ${doc.returns}`), width, "  "));
    }
    if (style.throwsTag) {
      for (const t of doc.throws ?? []) tags.push(...wrap(escapeBlock(`@throws ${t}`), width, "  "));
    }
  }
  if (tags.length > 0) body.push("", ...tags);

  return [`${indent}/**`, ...body.map((l) => (l ? `${indent} * ${l}` : `${indent} *`)), `${indent} */`];
}

// ─── C# XML docs ─────────────────────────────────────────────────────────────

function csharpDoc(node: KnowledgeNode, indent: string): string[] {
  const doc = node.doc;
  const p = `${indent}/// `;
  const width = wrapWidth(indent, "/// ");
  const text = doc.details ? `${doc.summary} ${doc.details}` : doc.summary;

  const lines = [`${p}<summary>`, ...wrap(xml(text), width).map((l) => p + l), `${p}</summary>`];
  if (isCallable(node)) {
    for (const param of doc.params ?? []) {
      if (isSelfParam(param.name)) continue;
      lines.push(...wrapTagged(`<param name="${xml(param.name)}">`, xml(param.description), "</param>", p, width));
    }
    if (doc.returns && !isVoidReturn(doc.returns)) {
      lines.push(...wrapTagged("<returns>", xml(doc.returns), "</returns>", p, width));
    }
    for (const t of doc.throws ?? []) {
      const { type, text: desc } = splitThrows(t, "System.Exception");
      lines.push(...wrapTagged(`<exception cref="${xml(type)}">`, xml(desc), "</exception>", p, width));
    }
  }
  return lines;
}

function wrapTagged(open: string, text: string, close: string, prefix: string, width: number): string[] {
  const single = `${open}${text}${close}`;
  if (single.length <= width) return [prefix + single];
  return [prefix + open, ...wrap(text, width).map((l) => prefix + l), prefix + close];
}

// ─── Go ──────────────────────────────────────────────────────────────────────

function goDoc(node: KnowledgeNode, indent: string): string[] {
  const doc = node.doc;
  const name = shortName(node.name);
  const width = wrapWidth(indent, "// ");
  const out: string[] = [...wrap(goSentence(name, doc.summary), width)];

  if (doc.details) out.push("", ...wrap(doc.details, width));
  if (isCallable(node)) {
    const params = (doc.params ?? []).filter((p) => !isSelfParam(p.name));
    if (params.length > 0) {
      out.push("", "Parameters:");
      for (const param of params) out.push(...wrap(`- ${param.name}: ${param.description}`, width - 2, "  ").map((l) => `  ${l}`));
    }
    if (doc.returns && !isVoidReturn(doc.returns)) out.push("", ...wrap(`Returns ${lowerFirst(doc.returns)}`, width));
    for (const t of doc.throws ?? []) out.push(...wrap(`Errors: ${t}`, width));
  }
  return out.map((l) => (l ? `${indent}// ${l}` : `${indent}//`));
}

/** Go convention: doc comments start with the symbol name. */
function goSentence(name: string, summary: string): string {
  const s = summary.trim().replace(/^this (function|method|type|struct|interface|class)\s+/i, "");
  if (s.startsWith(name + " ") || s === name) return s;
  const firstWord = s.split(/\s+/)[0] ?? "";
  const keepCase = /^[A-Z0-9]{2,}$/.test(firstWord);
  return `${name} ${keepCase ? s : lowerFirst(s)}`;
}

// ─── Rust ────────────────────────────────────────────────────────────────────

function rustDoc(node: KnowledgeNode, indent: string): string[] {
  const doc = node.doc;
  const width = wrapWidth(indent, "/// ");
  const out: string[] = [...wrap(doc.summary, width)];

  if (doc.details) out.push("", ...wrap(doc.details, width));
  if (isCallable(node)) {
    const params = (doc.params ?? []).filter((p) => !isSelfParam(p.name));
    if (params.length > 0) {
      out.push("", "# Arguments", "");
      for (const param of params) out.push(...wrap(`* \`${param.name}\` - ${param.description}`, width, "  "));
    }
    if (doc.returns && !isVoidReturn(doc.returns)) out.push("", "# Returns", "", ...wrap(doc.returns, width));
    if (doc.throws && doc.throws.length > 0) {
      out.push("", "# Errors", "");
      for (const t of doc.throws) out.push(...wrap(t, width));
    }
  }
  return out.map((l) => (l ? `${indent}/// ${l}` : `${indent}///`));
}

// ─── Python ──────────────────────────────────────────────────────────────────

function pythonDocstring(doc: NodeDoc, indent: string, includeSignature: boolean): string[] {
  const width = wrapWidth(indent, "");
  const params = includeSignature ? (doc.params ?? []).filter((p) => !isSelfParam(p.name)) : [];
  const returns = includeSignature && doc.returns && !isVoidReturn(doc.returns) ? doc.returns : undefined;
  const throws = includeSignature ? (doc.throws ?? []) : [];

  const all = [doc.summary, doc.details ?? "", ...params.map((p) => p.description), returns ?? "", ...throws].join(" ");
  const quote = all.includes("\\") ? 'r"""' : '"""';
  const esc = (s: string) => s.replace(/"""/g, '\\"\\"\\"');

  const summaryLines = wrap(esc(doc.summary), width - 6);
  const hasMore = !!doc.details || params.length > 0 || !!returns || throws.length > 0;
  if (!hasMore && summaryLines.length === 1) return [`${indent}${quote}${summaryLines[0]}"""`];

  const body: string[] = [...summaryLines];
  if (doc.details) body.push("", ...wrap(esc(doc.details), width));
  if (params.length > 0) {
    body.push("", "Args:");
    for (const p of params) body.push(...wrap(esc(`${p.name}: ${p.description}`), width - 4, "    ").map((l) => `    ${l}`));
  }
  if (returns) {
    body.push("", "Returns:");
    body.push(...wrap(esc(returns), width - 4).map((l) => `    ${l}`));
  }
  if (throws.length > 0) {
    body.push("", "Raises:");
    for (const t of throws) {
      const { type, text } = splitThrows(t, "Exception");
      body.push(...wrap(esc(`${type}: ${text}`), width - 4, "    ").map((l) => `    ${l}`));
    }
  }

  const [first, ...rest] = body;
  return [`${indent}${quote}${first}`, ...rest.map((l) => (l ? `${indent}${l}` : "")), `${indent}"""`];
}

// ─── File headers ────────────────────────────────────────────────────────────

function renderFileHeader(doc: NodeDoc, language: Language, indent: string): string[] {
  const text = doc.details ? [doc.summary, doc.details] : [doc.summary];
  const lineComment = (prefix: string) => {
    const width = wrapWidth(indent, prefix);
    const out: string[] = [];
    text.forEach((para, i) => {
      if (i > 0) out.push("");
      out.push(...wrap(para, width));
    });
    const bare = prefix.trimEnd();
    return out.map((l) => (l ? `${indent}${prefix}${l}` : `${indent}${bare}`));
  };
  const block = (tag?: string) => {
    const width = wrapWidth(indent, " * ");
    const out: string[] = [];
    text.forEach((para, i) => {
      if (i > 0) out.push("");
      out.push(...wrap(escapeBlock(para), width));
    });
    if (tag) out.push("", tag);
    return [`${indent}/**`, ...out.map((l) => (l ? `${indent} * ${l}` : `${indent} *`)), `${indent} */`];
  };

  switch (language) {
    case "typescript":
      return block("@packageDocumentation");
    case "javascript":
      return block("@file");
    case "c":
    case "cpp":
      return block("@file");
    case "java":
    case "kotlin":
      return block();
    case "csharp":
    case "go":
      return lineComment("// ");
    case "rust":
      return lineComment("//! ");
    case "python":
      return pythonDocstring(doc, indent, false);
    default:
      return [];
  }
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function isCallable(node: KnowledgeNode): boolean {
  return node.level === "function" || node.level === "method";
}

function isSelfParam(name: string): boolean {
  return name === "self" || name === "cls" || name === "this" || name === "&self" || name === "&mut self";
}

function isVoidReturn(returns: string): boolean {
  return /^(void|none|nothing|unit|\(\))\.?$/i.test(returns.trim());
}

export function shortName(name: string): string {
  const parts = name.split(/\.|::/);
  return parts[parts.length - 1] ?? name;
}

function lowerFirst(s: string): string {
  return s.charAt(0).toLowerCase() + s.slice(1);
}

function splitThrows(t: string, fallbackType: string): { type: string; text: string } {
  const m = t.match(/^([A-Z][\w.]*(?:Exception|Error))\b[:\s-]*(.*)$/);
  if (m) return { type: m[1]!, text: m[2] || m[1]! };
  return { type: fallbackType, text: t };
}

function escapeBlock(s: string): string {
  return s.replace(/\*\//g, "*\\/");
}

function xml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function wrapWidth(indent: string, prefix: string): number {
  return Math.max(MIN_WRAP, MAX_WIDTH - indent.length - prefix.length);
}

/** Greedy word wrap. Continuation lines get `hangingIndent`. Preserves explicit newlines. */
export function wrap(text: string, width: number, hangingIndent = ""): string[] {
  const out: string[] = [];
  for (const paragraph of text.trim().split(/\r?\n/)) {
    const words = paragraph.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      out.push("");
      continue;
    }
    let line = "";
    for (const word of words) {
      const prefix = out.length > 0 && line === "" && hangingIndent ? hangingIndent : "";
      if (line === "") {
        line = prefix + word;
      } else if (line.length + 1 + word.length > width) {
        out.push(line);
        line = hangingIndent + word;
      } else {
        line += " " + word;
      }
    }
    if (line) out.push(line);
  }
  return out;
}
