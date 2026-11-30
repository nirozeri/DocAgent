import fsp from "node:fs/promises";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import picomatch from "picomatch";
import type { FileEntry, FileManifest, Language, ResolvedConfig } from "../models/index.js";

const EXTENSION_MAP: Record<string, Language> = {
  ".ts": "typescript", ".tsx": "typescript", ".mts": "typescript",
  ".js": "javascript", ".jsx": "javascript", ".mjs": "javascript",
  ".py": "python", ".pyw": "python",
  ".java": "java",
  ".kt": "kotlin", ".kts": "kotlin",
  ".go": "go",
  ".rs": "rust",
  ".c": "c", ".h": "c",
  ".cpp": "cpp", ".hpp": "cpp", ".cc": "cpp", ".cxx": "cpp",
  ".cs": "csharp",
};

export async function discover(config: ResolvedConfig): Promise<FileManifest> {
  const ig = await loadGitignore(config.repoPath);
  const excludeMatch = config.exclude.length > 0 ? picomatch(config.exclude) : () => false;
  const includeMatch = config.include.length > 0 ? picomatch(config.include) : null;

  const files: FileEntry[] = [];

  for await (const entry of walkDirectory(config.repoPath, config.repoPath, ig, excludeMatch, includeMatch)) {
    files.push(entry);
  }

  const stats = buildStats(files);
  return { repoRoot: config.repoPath, files, stats };
}

/**
 * The same rules as discovery, for one path at a time (relative to the repo):
 * true when the file would be documented. Used by the file watcher.
 */
export async function createSourceFilter(config: ResolvedConfig): Promise<(relativePath: string) => boolean> {
  const ig = await loadGitignore(config.repoPath);
  const excludeMatch = config.exclude.length > 0 ? picomatch(config.exclude) : () => false;
  const includeMatch = config.include.length > 0 ? picomatch(config.include) : null;
  return (relativePath) => {
    const rel = relativePath.split(path.sep).join("/");
    if (!rel || rel.startsWith("../") || detectLanguage(rel) === "unknown") return false;
    const parts = rel.split("/");
    for (let i = 1; i <= parts.length; i++) {
      const prefix = parts.slice(0, i).join("/");
      if (ig.ignores(prefix) || excludeMatch(prefix) || excludeMatch(parts[i - 1]!)) return false;
    }
    return !includeMatch || includeMatch(rel);
  };
}

async function* walkDirectory(
  dir: string,
  root: string,
  ig: Ignore,
  excludeMatch: (path: string) => boolean,
  includeMatch: ((path: string) => boolean) | null,
  visited: Set<string> = new Set(),
): AsyncGenerator<FileEntry> {
  const realDir = await fsp.realpath(dir).catch(() => dir);
  if (visited.has(realDir)) return;
  visited.add(realDir);

  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return; // permission denied or unreadable
  }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(root, fullPath);

    if (ig.ignores(relativePath)) continue;
    if (excludeMatch(relativePath) || excludeMatch(entry.name)) continue;

    if (entry.isDirectory()) {
      yield* walkDirectory(fullPath, root, ig, excludeMatch, includeMatch, visited);
    } else if (entry.isFile()) {
      if (includeMatch && !includeMatch(relativePath)) continue;
      const language = detectLanguage(entry.name);
      if (language === "unknown") continue;
      if (await isBinary(fullPath)) continue;

      let size = 0;
      try {
        const stat = await fsp.stat(fullPath);
        size = stat.size;
      } catch {
        continue;
      }

      yield { path: relativePath, absolutePath: fullPath, language, size };
    }
  }
}

export function detectLanguage(filename: string): Language {
  const ext = path.extname(filename).toLowerCase();
  return EXTENSION_MAP[ext] ?? "unknown";
}

/** True for binary or unreadable files (both are skipped). */
async function isBinary(filePath: string): Promise<boolean> {
  let fd;
  try {
    fd = await fsp.open(filePath, "r");
  } catch {
    return true;
  }
  try {
    const buf = Buffer.alloc(512);
    const { bytesRead } = await fd.read(buf, 0, 512, 0);
    for (let i = 0; i < bytesRead; i++) {
      if (buf[i] === 0) return true;
    }
    return false;
  } finally {
    await fd.close();
  }
}

async function loadGitignore(repoRoot: string): Promise<Ignore> {
  const ig = ignore();
  const gitignorePath = path.join(repoRoot, ".gitignore");
  try {
    const content = await fsp.readFile(gitignorePath, "utf-8");
    ig.add(content);
  } catch {
    // no .gitignore — that's fine
  }
  return ig;
}

function buildStats(files: FileEntry[]): FileManifest["stats"] {
  const byLanguage: Partial<Record<Language, number>> = {};
  let totalSize = 0;
  for (const f of files) {
    byLanguage[f.language] = (byLanguage[f.language] ?? 0) + 1;
    totalSize += f.size;
  }
  return { total: files.length, byLanguage, totalSize };
}
