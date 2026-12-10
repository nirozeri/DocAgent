import path from "node:path";
import chalk from "chalk";
import type { Command } from "commander";
import type { LLMConfig, OutputFormat } from "../models/index.js";
import { defaultOutputDir, expandFormats } from "../config/index.js";
import { loadUserSettings } from "../config/user-settings.js";
import { aiLabel, testConnection } from "../app/ai.js";
import {
  ALL_CI_TARGETS, CI_TARGETS, PACKAGE_SPEC_HINT, disableAuto, docsStatus, enableAuto, loadAutoConfig, packageSpecProblem, runAuto, startWatcher, writeCiFiles,
  type AutoTrigger, type CiTarget, type DocsStatus,
} from "../auto/index.js";

/**
 * Commands that keep the docs up to date without running DocAgent by hand:
 * `auto on|off|run`, `watch`, `status`, `check` and `ci init`.
 */
export function registerAutoCommands(program: Command, llmFromFlags: (opts: Record<string, unknown>) => LLMConfig | undefined): void {
  const aiFlags = (cmd: Command) => cmd
    .option("--ai <provider>", "AI to use (default: the one used last time)")
    .option("--model <id>", "AI model name")
    .option("--base-url <url>", "Server URL for OpenAI-compatible providers")
    .option("--region <region>", "AWS region for Bedrock");

  const auto = program.command("auto").description("Keep the docs up to date automatically (after commits and/or while you work)");

  aiFlags(auto.command("on")
    .description("Turn on automatic updates for a project")
    .argument("[path]", "Project folder", ".")
    .option("--on <triggers...>", "commit (after each commit, pull and rebase) and/or save (while you work)", ["commit"])
    .option("-f, --formats <formats...>", "Doc files to make (default: the ones chosen last time)")
    .option("--comments", "After commits, also add doc comments on the branch docagent/docs-<branch>")
    .option("-o, --output <dir>", "Output folder (default: the one used last time, or ~/DocAgent)")
    .option("--keep-runs <n>", "Dated runs to keep per project (0 = all)", parseInt)
    .option("--quiet-seconds <n>", "For the watcher: seconds without changes before updating", parseInt)
    .option("--no-initial-run", "Don't document the current state right away"))
    .action(async (dir: string, opts: Record<string, unknown>) => {
      const repo = path.resolve(dir);
      const settings = loadUserSettings();
      const previous = await loadAutoConfig(repo);
      const llm = llmFromFlags(opts) ?? (previous?.llm as LLMConfig | undefined) ?? (settings.llm as LLMConfig | undefined);
      if (!llm) return fail("Choose an AI with --ai (for example --ai bedrock), or run `docagent` once to pick one.");
      if (llm.provider !== "none") {
        process.stdout.write(chalk.dim("  Testing the connection to the AI… "));
        const problem = await testConnection(llm);
        if (problem) { console.log(chalk.red("✗")); return fail(`${problem}\n  Automatic runs need an AI that works without questions (signed-in AWS, an env var key, or a local AI).`); }
        console.log(chalk.green("✓"));
      }
      const triggers = parseTriggers(opts["on"] as string[]);
      const result = await enableAuto(repo, {
        triggers,
        llm,
        formats: opts["formats"] ? expandFormats(opts["formats"] as string[]) : previous?.formats ?? (settings.formats as OutputFormat[] | undefined) ?? expandFormats(["all"]),
        comments: opts["comments"] ? "branch" : previous?.comments ?? "off",
        outputRoot: (opts["output"] as string | undefined) ?? previous?.outputRoot ?? settings.outputRoot ?? defaultOutputDir(),
        keepRuns: opts["keepRuns"] as number | undefined,
        quietSeconds: opts["quietSeconds"] as number | undefined,
      });
      for (const p of result.problems) console.log(chalk.yellow(`  ⚠ ${p}`));
      for (const n of result.notes) console.log(chalk.dim(`  ${n}`));
      if (!result.config.triggers.length) return fail("Nothing was turned on.");

      console.log(chalk.green.bold(`\n  ✅ Automatic updates are on for ${path.basename(repo)}`));
      console.log(`     ${describeTriggers(result.config.triggers, result.config.quietSeconds)}`);
      console.log(`     AI: ${aiLabel(llm)} · saved in ${result.config.outputRoot}`);
      if (result.hooks.length) console.log(chalk.dim(`     Git hooks: ${result.hooks.map((h) => path.basename(h)).join(", ")} in ${path.dirname(result.hooks[0]!)}`));
      if (result.hooks.some((h) => !h.includes(`${path.sep}.git${path.sep}`))) {
        console.log(chalk.yellow("     Note: this repo keeps its hooks in a committed folder (core.hooksPath) — commit or ignore the change as you prefer."));
      }
      console.log(chalk.dim("     Check any time with `docagent status`; turn off with `docagent auto off`.\n"));

      if (opts["initialRun"] !== false) {
        console.log(chalk.dim("  Documenting the current state now…"));
        const outcome = await runAuto(repo, result.config.triggers.includes("commit") ? "commit" : "save", { onStatus: (m) => console.log(chalk.dim(`   ${m}`)) });
        console.log(outcomeLine(outcome.status, outcome.message, outcome.outputDir));
      }
    });

  auto.command("off")
    .description("Turn off automatic updates (removes the git hooks and stops the watcher; your docs stay)")
    .argument("[path]", "Project folder", ".")
    .action(async (dir: string) => {
      const res = await disableAuto(path.resolve(dir));
      console.log(chalk.green("  Automatic updates are off."));
      if (res.hooks.length) console.log(chalk.dim(`  Removed DocAgent's part of: ${res.hooks.join(", ")}`));
      if (res.stoppedWatcher) console.log(chalk.dim("  Stopped the background watcher."));
    });

  auto.command("run")
    .description("Run one automatic update now (what the git hooks call)")
    .option("--trigger <kind>", "commit or save", "commit")
    .option("--path <dir>", "Project folder", ".")
    .action(async (opts: { trigger: string; path: string }) => {
      const outcome = await runAuto(path.resolve(opts.path), parseTriggers([opts.trigger])[0]!);
      if (process.stdout.isTTY) console.log(outcomeLine(outcome.status, outcome.message, outcome.outputDir));
      process.exitCode = outcome.status === "failed" ? 1 : 0;
    });

  aiFlags(program.command("watch")
    .description("Update the docs while you work — once files have been unchanged for a few seconds (Ctrl+C to stop)")
    .argument("[path]", "Project folder", ".")
    .option("--quiet-seconds <n>", "Seconds without changes before updating", parseInt)
    .option("--background", "Run without output (used by `docagent auto on --on save`)"))
    .action(async (dir: string, opts: Record<string, unknown>) => {
      const repo = path.resolve(dir);
      const background = Boolean(opts["background"]);
      if (!(await loadAutoConfig(repo))) {
        const settings = loadUserSettings();
        const llm = llmFromFlags(opts) ?? (settings.llm as LLMConfig | undefined);
        if (!llm) return fail("Choose an AI with --ai, or run `docagent` once to pick one.");
        await enableAuto(repo, {
          triggers: [],
          llm,
          formats: (settings.formats as OutputFormat[] | undefined) ?? expandFormats(["all"]),
          outputRoot: settings.outputRoot ?? defaultOutputDir(),
        });
      }
      const watcher = await startWatcher(repo, {
        quietSeconds: opts["quietSeconds"] as number | undefined,
        onEvent: background ? undefined : (e) => {
          if (e.type === "change") console.log(chalk.dim(`  changed  ${e.files.join(", ")}`));
          else console.log(outcomeLine(e.outcome.status, e.outcome.message, e.outcome.outputDir));
        },
      });
      if (!background) console.log(chalk.bold(`  👀 Watching ${repo}`) + chalk.dim("  — docs update shortly after you stop typing. Ctrl+C to stop."));
      await new Promise<void>((resolve) => {
        for (const sig of ["SIGINT", "SIGTERM"] as const) process.once(sig, () => resolve());
      });
      await watcher.close();
    });

  aiFlags(program.command("review").alias("assess")
    .description("Check the existing documentation (no AI, nothing is written); add --plan to have an AI write a plan to fix it")
    .argument("[source]", "Folder path or git URL", ".")
    .option("-b, --branch <name>", "Branch to use for a git URL")
    .option("--plan", "Write a plan to fix the docs with an AI (default: the one used last time)")
    .option("--json", "Machine-readable output"))
    .action(async (src: string, opts: Record<string, unknown>) => {
      const { assessProject } = await import("../app/assess.js");
      const { printAssessment, printFixPlan } = await import("./assess-print.js");
      const json = Boolean(opts["json"]);
      const a = await assessProject(src, { branch: opts["branch"] as string | undefined, onStatus: json ? undefined : (m) => console.log(chalk.dim(`  ${m}`)) });
      if (!opts["plan"]) { if (json) console.log(JSON.stringify(a, null, 2)); else printAssessment(a); return; }
      const { createFixPlan } = await import("../app/plan.js");
      const llm = llmFromFlags(opts) ?? (loadUserSettings().llm as LLMConfig | undefined);
      if (!json) { printAssessment(a, { plan: false }); console.log(chalk.dim(`\n  Writing the plan${llm && llm.provider !== "none" ? ` with ${aiLabel(llm)}` : ""}…`)); }
      const plan = await createFixPlan(a, llm);
      if (json) console.log(JSON.stringify({ assessment: a, plan }, null, 2));
      else printFixPlan(plan);
    });

  program.command("status")
    .description("Are the docs up to date? What keeps them that way, and the last runs")
    .argument("[path]", "Project folder", ".")
    .option("--json", "Machine-readable output")
    .action(async (dir: string, opts: { json?: boolean }) => {
      const status = await docsStatus(path.resolve(dir));
      if (opts.json) { console.log(JSON.stringify(status, null, 2)); return; }
      printStatus(status);
    });

  program.command("check")
    .description("Exit with 1 when the docs are behind the code (for CI or a pre-push hook)")
    .argument("[path]", "Project folder", ".")
    .option("-o, --output <dir>", "Output folder to look in")
    .action(async (dir: string, opts: { output?: string }) => {
      const status = await docsStatus(path.resolve(dir), opts.output);
      if (status.upToDate) { console.log(chalk.green("  ✓ Docs are up to date.")); return; }
      console.log(chalk.yellow(`  ✗ ${behindText(status)}`));
      process.exitCode = 1;
    });

  aiFlags(program.command("ci").command("init")
    .description(`Write CI workflow files that update the docs on every push (${ALL_CI_TARGETS.join(", ")})`)
    .argument("[path]", "Project folder", ".")
    .option("--target <targets...>", `CI systems: ${ALL_CI_TARGETS.join(", ")} or all`, ["all"])
    .option("--package <spec>", "Where CI installs DocAgent from: a release tarball URL, name@exact-version, or a git URL pinned to a tag; otherwise set DOCAGENT_PACKAGE in CI")
    .option("--branch <name>", "Branch whose pushes update the docs", "main")
    .option("--comments", "Also add doc comments and push them as the branch docagent/docs-<branch>"))
    .action(async (dir: string, opts: Record<string, unknown>) => {
      const repo = path.resolve(dir);
      const raw = (opts["target"] as string[]).flatMap((t) => t.split(","));
      const targets = (raw.includes("all") ? ALL_CI_TARGETS : raw) as CiTarget[];
      const unknown = targets.filter((t) => !(t in CI_TARGETS));
      if (unknown.length) return fail(`Unknown CI system: ${unknown.join(", ")}. Choose from ${ALL_CI_TARGETS.join(", ")}.`);
      const specProblem = opts["package"] !== undefined ? packageSpecProblem(String(opts["package"])) : null;
      if (specProblem) return fail(`--package: ${specProblem}`);
      const saved = (await loadAutoConfig(repo))?.llm ?? loadUserSettings().llm;
      const llm = llmFromFlags(opts) ?? (saved as LLMConfig | undefined) ?? { provider: "bedrock", model: "global.anthropic.claude-sonnet-5-5", region: "us-east-1" };
      const results = await writeCiFiles(repo, targets, {
        llm: { provider: llm.provider, model: llm.model, region: llm.region, baseUrl: llm.baseUrl },
        packageSpec: opts["package"] as string | undefined,
        branch: opts["branch"] as string,
        comments: Boolean(opts["comments"]),
      });
      for (const r of results) {
        const mark = r.status === "written" ? chalk.green("✓") : chalk.dim("–");
        console.log(`  ${mark} ${CI_TARGETS[r.target].title.padEnd(28)} ${r.file}${r.note ? chalk.dim(`  (${r.note})`) : ""}`);
      }
      console.log(chalk.dim(`\n  AI in CI: ${aiLabel(llm)}. ${opts["package"] ? "" : `Set DOCAGENT_PACKAGE in your CI settings to ${PACKAGE_SPEC_HINT}. `}Keep only the files for the CI you use.`));
    });
}

function parseTriggers(raw: string[]): AutoTrigger[] {
  const out = new Set<AutoTrigger>();
  for (const t of raw.flatMap((x) => x.split(","))) {
    if (t === "commit" || t === "commits") out.add("commit");
    else if (t === "save" || t === "watch" || t === "files") out.add("save");
    else throw new Error(`Unknown trigger "${t}" — use commit and/or save.`);
  }
  return [...out];
}

function describeTriggers(triggers: AutoTrigger[], quietSeconds: number): string {
  const parts: string[] = [];
  if (triggers.includes("commit")) parts.push("after every commit, pull and rebase");
  if (triggers.includes("save")) parts.push(`while you work (${quietSeconds}s after the last change)`);
  return `Docs update ${parts.join(" and ")}.`;
}

function outcomeLine(status: string, message: string, dir?: string): string {
  const mark = status === "done" ? chalk.green("  ✓") : status === "failed" ? chalk.red("  ✗") : chalk.dim("  –");
  return `${mark} ${message}${dir ? chalk.dim(`  → ${dir}`) : ""}`;
}

function behindText(s: DocsStatus): string {
  if (!s.latest) return "This project hasn't been documented yet.";
  if (s.latest.status !== "completed" && s.latest.status !== "completed-with-errors") return `The last run didn't finish (${s.latest.status}).`;
  return `Docs are ${s.commitsBehind} commit${s.commitsBehind === 1 ? "" : "s"} behind (${s.filesChanged ?? 0} files changed since ${s.latest.commit?.slice(0, 7)}).`;
}

function printStatus(s: DocsStatus): void {
  console.log(chalk.bold(`\n  📄 ${path.basename(s.repoPath)}`));
  if (s.upToDate) console.log(chalk.green(`     ✓ Docs are up to date${s.latest?.commit ? ` (commit ${s.latest.commit.slice(0, 7)})` : ""}`));
  else console.log(chalk.yellow(`     ${behindText(s)}`));

  const on: string[] = [];
  if (s.hooks) on.push("after every commit");
  if (s.watcher) on.push("while you work");
  console.log(`     Automatic updates: ${on.length ? chalk.green(on.join(" + ")) : chalk.dim("off — turn on with `docagent auto on`")}`);
  if (s.auto && on.length) console.log(chalk.dim(`     AI: ${aiLabel(s.auto.llm as LLMConfig)} · saved in ${s.auto.outputRoot}`));
  if (s.running) console.log(chalk.cyan("     ⟳ A run is in progress right now."));
  if (s.working) console.log(chalk.dim(`     Live docs (watcher): ${s.working.dir}`));

  if (s.recent.length) {
    console.log(chalk.bold("\n     Recent runs"));
    for (const r of s.recent) {
      const when = new Date(r.startedAt).toLocaleString();
      const mark = r.status === "completed" ? chalk.green("✓") : r.status === "failed" ? chalk.red("✗") : chalk.yellow("•");
      console.log(`     ${mark} ${when.padEnd(22)} ${(r.trigger ?? "manual").padEnd(7)} ${(r.commit?.slice(0, 7) ?? "").padEnd(8)} ${chalk.dim(path.basename(r.dir))}`);
    }
  }
  if (s.log.length) {
    console.log(chalk.bold("\n     Automatic run log"));
    for (const line of s.log.slice(-5)) console.log(chalk.dim(`     ${line}`));
  }
  console.log("");
}

function fail(message: string): void {
  console.error(chalk.red(`  ✗ ${message}`));
  process.exitCode = 2;
}
