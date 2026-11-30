import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "../config/index.js";
import { createSourceFilter } from "../discovery/index.js";
import { runAuto, type AutoOutcome } from "./runner.js";
import { AUTO_DEFAULTS, autoStateDir, loadAutoConfig } from "./state.js";

export interface Watcher {
  close(): Promise<void>;
}

/**
 * Watch a project and update its docs once files have been quiet for a while.
 * Only files DocAgent would document count (same .gitignore / exclude rules);
 * changes to the docs themselves are ignored. Runs go to the project's `working`
 * folder and never touch the code.
 */
export async function startWatcher(
  repoPath: string,
  opts: { quietSeconds?: number; onEvent?: (e: { type: "change"; files: string[] } | { type: "run"; outcome: AutoOutcome }) => void } = {},
): Promise<Watcher> {
  const repo = path.resolve(repoPath);
  const auto = await loadAutoConfig(repo);
  const quietMs = 1000 * (opts.quietSeconds ?? auto?.quietSeconds ?? AUTO_DEFAULTS.quietSeconds);
  const config = await loadConfig({ repoPath: repo, outputDir: auto?.outputRoot });
  const outside = path.relative(repo, config.outputDir);
  if (outside && !outside.startsWith("..") && !path.isAbsolute(outside)) config.exclude.push(outside, `${outside}/**`);
  const isSource = await createSourceFilter(config);

  const changed = new Set<string>();
  let timer: NodeJS.Timeout | null = null;
  let running: Promise<void> | null = null;

  const flush = () => {
    timer = null;
    if (running) { timer = setTimeout(flush, quietMs); return; } // try again after the current run
    changed.clear();
    running = runAuto(repo, "save")
      .then((outcome) => opts.onEvent?.({ type: "run", outcome }))
      .catch(() => undefined)
      .finally(() => { running = null; });
  };

  const watcher = fs.watch(repo, { recursive: true }, (_event, name) => {
    if (!name) return;
    const rel = String(name);
    if (!isSource(rel)) return;
    changed.add(rel);
    opts.onEvent?.({ type: "change", files: [rel] });
    if (timer) clearTimeout(timer);
    timer = setTimeout(flush, quietMs);
  });

  const pidFile = path.join(await autoStateDir(repo), "watch.pid");
  await fsp.mkdir(path.dirname(pidFile), { recursive: true });
  await fsp.writeFile(pidFile, String(process.pid));

  return {
    async close() {
      watcher.close();
      if (timer) clearTimeout(timer);
      await running;
      const owner = await fsp.readFile(pidFile, "utf-8").catch(() => "");
      if (owner === String(process.pid)) await fsp.rm(pidFile, { force: true });
    },
  };
}
