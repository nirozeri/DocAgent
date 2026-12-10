import path from "node:path";
import chalk from "chalk";
import { Command } from "commander";
import { expandFormats } from "../config/index.js";
import { loadUserSettings } from "../config/user-settings.js";
import type { EngineResult } from "../engine.js";
import { VERSION } from "../version.js";
import type { LLMConfig, OutputFormat } from "../models/index.js";
import { ProgressTracker, clockDuration } from "../app/progress.js";
import { executeRun, prepareRun, rememberRun, formatsFor, keepTriggers, toInlineDocsMode, type KeepChoice, type PreparedRun } from "../app/session.js";
import { PACKAGE_SPEC_HINT, applyFollowUp, availableTriggers, loadAutoConfig, type CiTarget } from "../auto/index.js";
import { openInBrowser } from "../app/open.js";
import { Asker } from "./ask.js";
import { confirmPlan, runWizard } from "./wizard.js";
import { LiveProgress } from "./live-progress.js";
import { registerAutoCommands } from "./auto-commands.js";
import { pruneRuns } from "../app/runs.js";

const PROVIDERS = ["ollama", "anthropic", "openai", "bedrock", "codex", "none"];

export async function run(argv: string[]): Promise<void> {
  const program = new Command();

  program
    .name("docagent")
    .description("Turn a codebase into clear, multi-level docs for people and AI assistants.\n\n  docagent          guided setup in the terminal\n  docagent ui       the same in your browser")
    .version(VERSION)
    .argument("[source]", "Folder path or git URL to document")
    .option("-p, --path <dir>", "Folder to document (same as [source])")
    .option("-b, --branch <name>", "Branch to use for a git URL")
    .option("-o, --output <dir>", "Output folder (default: ~/DocAgent). Each run is saved in <dir>/<project>/<date>_<branch>-<commit>_<ai>/, with <dir>/<project>/latest pointing at the newest")
    .option("-f, --formats <formats...>", "knowledge, llms-txt, agents-md, markdown, html — or 'ai' / 'all' (default: all)")
    .option("--ai <provider>", `AI to use: ${PROVIDERS.join(", ")}`)
    .option("--model <id>", "AI model name")
    .option("--base-url <url>", "Server URL for OpenAI-compatible providers (LM Studio, vLLM, …)")
    .option("--region <region>", "AWS region for Bedrock")
    .option("--inline-docs [where]", "Also add doc comments to the source code: \"branch\" (default, a new git branch) or \"direct\" (into your files)")
    .option("-y, --yes", "Don't ask questions — use flags, config and last-used settings")
    .option("--docs-branch <name>", "With --inline-docs branch: always use this branch, moving it to the new docs commit")
    .option("--keep-runs <n>", "Delete older run folders, keeping the newest n for this project", parseInt)
    .option("--fresh", "Regenerate everything instead of reusing unchanged docs from the last run")
    .option("-c, --config <file>", "Config file path (default: .docagent.yml in the repo)")
    .option("-e, --exclude <patterns...>", "Exclude glob patterns")
    .option("-i, --include <patterns...>", "Include glob patterns")
    .option("--concurrency <n>", "Max parallel AI requests (default: 5)", parseInt)
    .option("--ci", "CI mode: non-interactive, plain output")
    .option("--quiet", "Only show errors")
    .option("--verbose", "Verbose output")
    .action(async (sourceArg: string | undefined, opts: Record<string, unknown>) => {
      process.exitCode = await main(sourceArg, opts);
    });

  program
    .command("ui")
    .description("Open DocAgent in your browser")
    .option("--port <n>", "Port to use (default: a free one)", parseInt)
    .option("--no-open", "Don't open the browser automatically")
    .action(async (opts: { port?: number; open?: boolean }) => {
      const { startUiServer } = await import("../ui/server.js");
      const server = await startUiServer({ port: opts.port });
      console.log("");
      if (opts.open !== false) {
        console.log(chalk.bold("  📄 DocAgent is open in your browser"));
        console.log(`     If it didn't open, go to: ${chalk.cyan(server.url)}`);
      } else {
        console.log(chalk.bold("  📄 DocAgent is ready"));
        console.log(`     Open this link in your browser: ${chalk.cyan(server.url)}`);
      }
      console.log(chalk.dim("     Keep this window open while you use it. Press Ctrl+C to quit.\n"));
      if (opts.open !== false) openInBrowser(server.url);
      await new Promise<void>((resolve) => process.once("SIGINT", () => { server.close(); resolve(); }));
    });

  program.addHelpText("after", `
Typical use:
  docagent                    3 questions, then your docs (or: docagent ui)
  docagent review             how good are the current docs? (no AI)
  docagent auto on            update the docs after every commit
  docagent ci init --target github
                              update the docs in GitHub Actions
  docagent status             are the docs up to date?`);

  // Subcommands have their own --ai/--model/-o; let them see their options.
  program.enablePositionalOptions();
  registerAutoCommands(program, llmFromFlags);

  await program.parseAsync(argv);
}

async function main(sourceArg: string | undefined, opts: Record<string, unknown>): Promise<number> {
  const settings = loadUserSettings();
  const interactive = !opts["yes"] && !opts["ci"] && process.stdin.isTTY === true && process.stdout.isTTY === true;
  const quiet = Boolean(opts["quiet"]);
  const ask = interactive ? new Asker() : null;
  let prepared: PreparedRun | null = null;

  try {
    // ── Gather choices (wizard or flags) ─────────────────────────────────
    let source = sourceArg ?? (opts["path"] as string | undefined);
    let branch = opts["branch"] as string | undefined;
    let llm = llmFromFlags(opts);
    let formats: OutputFormat[] | undefined = opts["formats"] ? expandFormats(opts["formats"] as string[]) : undefined;
    let outputRoot = opts["output"] as string | undefined;
    let inlineDocs = opts["inlineDocs"] === undefined ? undefined : toInlineDocsMode(opts["inlineDocs"]);

    let guided = false;
    if (ask && !source) {
      const answers = await runWizard(ask, settings);
      guided = true;
      ({ source, branch } = answers);
      llm = answers.llm ?? { provider: "none", model: "" };
      formats = formatsFor(answers.outputs);
      inlineDocs = answers.comments;
      outputRoot ??= answers.outputRoot;
    }

    // ── Read the code and show the plan ──────────────────────────────────
    const tracker = new ProgressTracker();
    if (!quiet) console.log("");
    prepared = await prepareRun({
      source: source ?? process.cwd(),
      branch,
      llm,
      formats,
      inlineDocs: inlineDocs ?? (interactive ? toInlineDocsMode(settings.inlineDocs) : undefined),
      outputDir: outputRoot,
      configFile: opts["config"] as string | undefined,
      include: opts["include"] as string[] | undefined,
      exclude: opts["exclude"] as string[] | undefined,
      concurrency: opts["concurrency"] as number | undefined,
      fresh: opts["fresh"] as boolean | undefined,
      docsBranch: opts["docsBranch"] as string | undefined,
      trigger: opts["ci"] ? "ci" : "manual",
      ci: opts["ci"] as boolean | undefined,
      quiet,
      verbose: opts["verbose"] as boolean | undefined,
    }, { reporters: [tracker], onStatus: (m) => { if (!quiet) console.log(chalk.dim(`   ${m}`)); } });
    const { engine, plan, summary, config } = prepared;
    for (const notice of config.notices ?? []) console.warn(chalk.yellow(`  ⚠ ${notice}`));
    if (opts["config"]) warnOnStoredSecret(config.llm);

    if (plan.files === 0) {
      console.log(chalk.yellow("\n  I couldn't find any code to document in this folder."));
      console.log(chalk.dim("  Supported: TypeScript, JavaScript, Python, Java, Kotlin, Go, Rust, C, C++, C#."));
      return 1;
    }

    if (ask) {
      if (!(await confirmPlan(ask, summary))) { console.log("  OK, nothing was changed."); return 0; }
    } else if (!quiet) {
      const reused = summary.reused ? ` (${summary.reused.toLocaleString()} already done last time)` : "";
      console.log(`  ${summary.projectName} · ${summary.projectSize} · ${summary.ai}${summary.time ? ` · ${summary.time}${reused}` : ""}`);
    }
    ask?.close();

    // ── Run ──────────────────────────────────────────────────────────────
    if (!quiet) console.log("");
    const live = quiet ? null : new LiveProgress(tracker, { plain: Boolean(opts["ci"]) });
    let interrupts = 0;
    const onSigint = () => {
      if (++interrupts > 1) { live?.stop(); process.exit(130); }
      live?.markPausing();
      engine.pause();
    };
    process.on("SIGINT", onSigint);
    const result = await executeRun(prepared);
    process.removeListener("SIGINT", onSigint);
    live?.stop();

    const keep = opts["keepRuns"] as number | undefined;
    if (keep && keep > 0) await pruneRuns(prepared.folder.projectDir, keep);
    rememberRun(prepared, result, { secondsPerAnswer: tracker.secondsPerAnswer(), answers: tracker.snapshot().answers.done }, { saveChoices: interactive });
    const finished = result.status === "completed" || result.status === "completed-with-errors";
    if (!quiet) await printOutcome(result, prepared, tracker, ask && !(guided && finished) ? new Asker() : null);
    if (guided && finished) {
      const again = new Asker();
      const choice = await askKeepFresh(again, prepared);
      again.close();
      if (choice) await setUpFollowUp(prepared, choice);
      const site = path.join(prepared.config.outputDir, "html", "index.html");
      if (prepared.config.formats.includes("html")) {
        const again = new Asker();
        if (await again.confirm("\n  Open the website now?", true)) openInBrowser(site);
        again.close();
      }
    }
    return result.status === "completed" ? 0 : result.status === "completed-with-errors" || result.status === "paused" ? 1 : 2;
  } catch (error) {
    console.error(chalk.red(`\n  ✗ ${error instanceof Error ? error.message : String(error)}`));
    return 2;
  } finally {
    ask?.close();
  }
}

/**
 * After a successful guided run: offer to keep the docs fresh, now that the
 * user has seen what they get. Returns null for "not now" (nothing is changed).
 */
async function askKeepFresh(ask: Asker, run: PreparedRun): Promise<{ keep: KeepChoice; ci: CiTarget[] } | null> {
  if (run.resolved.cloned) {
    console.log(chalk.dim("\n  To keep these docs fresh, run DocAgent in a clone of the repository: `docagent auto on` or `docagent ci init --target github`."));
    return null;
  }
  const repo = run.resolved.repoPath;
  const current = (await loadAutoConfig(repo))?.triggers ?? [];
  if (current.length) {
    console.log(chalk.dim(`\n  🔁 Automatic updates are already on (${current.join(", ")}). See \`docagent status\`.`));
    return null;
  }
  const isGit = !(await availableTriggers(repo)).commit;
  if (!isGit) {
    const watch = await ask.confirm("\n  Keep the docs up to date while you work? (a few seconds after you stop changing files)", false);
    return watch ? { keep: "save", ci: [] } : null;
  }
  const pick = await ask.choose("\n  Keep these docs up to date?", [
    { label: "After every commit", value: "commit" as const, hint: "git hooks on this computer · runs in the background" },
    { label: "In GitHub Actions", value: "github" as const, hint: "adds .github/workflows/docagent.yml" },
    { label: "Both", value: "both" as const },
    { label: "Not now", value: "no" as const, hint: "turn on later with `docagent auto on` or `docagent ci init`" },
  ], 0);
  if (pick === "no") return null;
  return { keep: pick === "github" ? "manual" : "commit", ci: pick === "commit" ? [] : ["github"] };
}

/** Turn on the automatic updates and CI files the user chose. */
async function setUpFollowUp(run: PreparedRun, choice: { keep: KeepChoice; ci: CiTarget[] }): Promise<void> {
  try {
    const res = await applyFollowUp({
      repoPath: run.resolved.repoPath,
      llm: run.config.llm,
      formats: run.config.formats,
      inlineDocs: run.config.inlineDocs,
      outputRoot: path.dirname(run.folder.projectDir),
      branch: run.resolved.branch,
    }, { triggers: keepTriggers(choice.keep), ci: choice.ci });
    const on = res.triggers.map((t) => (t === "commit" ? "after every commit" : "while you work")).join(" and ");
    if (on) console.log(chalk.green(`\n  🔁 The docs will now update ${on}.`) + chalk.dim(" See `docagent status`; turn off with `docagent auto off`."));
    if (res.turnedOff) console.log(chalk.dim("\n  Automatic updates are now off for this project."));
    for (const p of res.problems) console.log(chalk.yellow(`     ⚠ ${p}`));
    for (const n of res.notes) console.log(chalk.dim(`     ${n}`));
    if (res.ciFiles.length) {
      console.log(chalk.green(`  ⚙️  CI files: ${res.ciFiles.map((f) => `${f.file}${f.status === "exists" ? " (already there)" : ""}`).join(", ")}`));
      for (const f of res.ciFiles.filter((x) => x.note && x.status === "written")) console.log(chalk.dim(`     ${f.note}`));
      console.log(chalk.dim(`     Set DOCAGENT_PACKAGE in your CI to ${PACKAGE_SPEC_HINT}.`));
    }
  } catch (error) {
    console.log(chalk.yellow(`  ⚠ Couldn't set up automatic updates: ${error instanceof Error ? error.message : String(error)}`));
  }
}

function llmFromFlags(opts: Record<string, unknown>): LLMConfig | undefined {
  const provider = opts["ai"] as string | undefined;
  if (!provider) return undefined;
  if (!PROVIDERS.includes(provider)) throw new Error(`Unknown AI "${provider}". Choose one of: ${PROVIDERS.join(", ")}`);
  return {
    provider,
    model: (opts["model"] as string | undefined) ?? "",
    baseUrl: opts["baseUrl"] as string | undefined,
    region: opts["region"] as string | undefined,
  };
}

/** API keys in config files are easily committed by accident — nudge towards env vars. */
function warnOnStoredSecret(fileLLM: LLMConfig | undefined): void {
  if (fileLLM?.apiKey) {
    console.warn(chalk.yellow(`  ⚠ Your --config file contains an apiKey. Remove it and set an environment variable instead (apiKeyEnv: ${fileLLM.apiKeyEnv ?? "ANTHROPIC_API_KEY / OPENAI_API_KEY"}).`));
  }
}

async function printOutcome(result: EngineResult, run: PreparedRun, tracker: ProgressTracker, ask: Asker | null): Promise<void> {
  const state = tracker.snapshot();
  const out = run.config.outputDir;
  const rel = (p: string) => { const r = path.relative(process.cwd(), p); return !r ? "." : r.startsWith("..") ? p : r; };
  console.log("");

  if (result.status === "paused") {
    console.log(chalk.bold(`  ⏸  Paused. ${state.answers.done ? `${state.answers.done.toLocaleString()} AI answers are saved.` : "Nothing was lost."}`));
    console.log(chalk.dim("     Run DocAgent again with the same project to continue where you left off.\n"));
    return;
  }
  if (result.status === "failed") {
    console.log(chalk.red(`  ✗ That didn't work.`));
    console.log(`    ${(result.errors[0]?.error ?? "Unknown error").split("\n").join("\n    ")}\n`);
    return;
  }

  const details = [`${state.answers.done.toLocaleString()} AI answers`];
  if (state.skipped) details.push(`${state.skipped} kept a simpler description`);
  console.log(chalk.green.bold(`  ✅ Done in ${clockDuration(state.elapsedSeconds)}`) + (run.config.llm ? chalk.dim(`  ·  ${details.join(" · ")}`) : ""));
  if (result.status === "completed-with-errors") {
    const files = result.errors.map((e) => e.file).filter(Boolean);
    console.log(chalk.yellow(`     ${files.length} file${files.length === 1 ? "" : "s"} couldn't be read and ${files.length === 1 ? "was" : "were"} skipped: ${files.slice(0, 3).join(", ")}${files.length > 3 ? ", …" : ""}`));
  }

  console.log(`\n  Your docs are in ${chalk.cyan(rel(out))}`);
  console.log(chalk.dim(`  (${rel(path.join(run.folder.projectDir, "latest"))} always points at the newest run; run.json there says what was documented and how)\n`));
  const site = path.join(out, "html", "index.html");
  const has = (f: OutputFormat) => run.config.formats.includes(f);
  if (has("html")) console.log(`  👀 Read them         ${chalk.cyan(rel(site))}`);
  if (has("agents-md")) console.log(`  🤖 For AI assistants  copy ${chalk.cyan("AGENTS.md")} into your project, or give your AI ${chalk.cyan("llms-full.txt")}`);
  if (has("markdown")) console.log(`  📝 Markdown          ${chalk.cyan(rel(path.join(out, "markdown")))}`);
  if (result.readmeDraft) {
    console.log(`  📄 README draft      ${chalk.cyan(rel(result.readmeDraft.file))}${result.readmeDraft.by === "template" ? chalk.dim(" (template — no AI)") : ""}`);
    console.log(chalk.dim(`                       edit it, then save it as README.md in the project (or use “Edit” in docagent ui)`));
  }
  const inline = result.inlineDocs;
  if (inline?.branch) {
    console.log(`  ✍️  Code comments     added to ${inline.filesModified.length} files on branch ${chalk.green(inline.branch)}`);
    console.log(chalk.dim(`                       review: git -C ${run.resolved.repoPath} log -p ${inline.branch} -1`));
  } else if (inline?.mode === "direct" && inline.filesModified.length) {
    console.log(`  ✍️  Code comments     written into ${inline.filesModified.length} files in ${chalk.cyan(rel(run.resolved.repoPath))}`);
    console.log(chalk.dim(`                       review: git -C ${run.resolved.repoPath} diff`));
  } else if (inline?.skippedReason) {
    console.log(chalk.yellow(`  ✍️  Code comments weren't added: ${inline.skippedReason}`));
  }
  if (inline?.filesSkippedChanged.length) {
    const why = inline.mode === "direct" ? "changed while DocAgent was working" : "have uncommitted changes";
    console.log(chalk.yellow(`                       ${inline.filesSkippedChanged.length} files were left alone because they ${why} — run again to include them`));
  }
  console.log(chalk.dim("\n  Next time, only code that changed is redone — so it's much faster.\n"));

  if (ask && has("html")) {
    if (await ask.confirm("  Open the website now?", true)) openInBrowser(site);
    ask.close();
  }
}
