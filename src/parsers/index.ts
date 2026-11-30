import fsp from "node:fs/promises";
import type { FileEntry, Language, LanguageParser, ParsedFile } from "../models/index.js";
import { TypeScriptParser } from "./typescript.js";
import { TreeSitterParser } from "./tree-sitter.js";
import { FallbackParser } from "./fallback.js";

export class ParserRegistry {
  private parsers = new Map<Language, LanguageParser>();
  private fallback: LanguageParser;

  constructor() {
    this.fallback = new FallbackParser();
    this.register(new TypeScriptParser());
    this.register(new TreeSitterParser());
  }

  register(parser: LanguageParser): void {
    for (const lang of parser.languages) {
      this.parsers.set(lang, parser);
    }
  }

  async parse(file: FileEntry): Promise<ParsedFile> {
    const source = await fsp.readFile(file.absolutePath, "utf-8");
    const parser = this.parsers.get(file.language) ?? this.fallback;

    try {
      return await parser.parse(file.path, source);
    } catch (error) {
      return {
        path: file.path,
        language: file.language,
        functions: [],
        classes: [],
        imports: [],
        exports: [],
        comments: [],
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}
