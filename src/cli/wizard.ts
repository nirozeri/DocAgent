import path from "node:path";
import chalk from "chalk";
import type { InlineDocsMode, LLMConfig } from "../models/index.js";
import { PROVIDER_DEFAULTS, type ProviderName } from "../llm/index.js";
import { isRemoteRepo } from "../source/index.js";
import { defaultOutputDir } from "../config/index.js";
import { ALL_CI_TARGETS, availableTriggers, loadAutoConfig, type CiTarget } from "../auto/index.js";
import type { UserSettings } from "../config/user-settings.js";
import {
  RECOMMENDED_OLLAMA_MODEL, defaultRegion, detectAiOptions, downloadOllamaModel, listModels, pickDefaultAi, startOllama, testConnection,
  type AiOption, type ModelOption,
} from "../app/ai.js";
import { COMMENT_CHOICES, KEEP_CHOICES, keepChoiceFor, type KeepChoice, OUTPUT_CHOICES, choicesFor, formatsFor, normalizeSource, toInlineDocsMode, type OutputChoice, type PlanSummary } from "../app/session.js";
import { Asker } from "./ask.js";
import { assessProject, choicesFromPlan } from "../app/assess.js";
import { printAssessment, printFixPlan } from "./assess-print.js";
import { createFixPlan } from "../app/plan.js";

export interface WizardAnswers {
  source: string;
  branch?: string;
  llm?: LLMConfig;
  outputs: OutputChoice[];
  comments: InlineDocsMode;
  outputRoot: string;
  /** Set up after the first run finishes. */
  keep: KeepChoice;
  ci: CiTarget[];
}

const API_KEY_ENV: Partial<Record<ProviderName, string>> = { anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY" };

/** Five questions, each with a sensible default (press Enter). */
export async function runWizard(ask: Asker, defaults: UserSettings): Promise<WizardAnswers> {
  console.log("");
  console.log(chalk.bold("  📄 DocAgent"));
  console.log(chalk.dim("     Turns your code into clear docs — for you, your team and your AI assistant."));
  console.log(chalk.dim("     Five quick questions. Press Enter to accept the suggestion in (brackets).\n"));

  // ── 1. Which project ─────────────────────────────────────────────────
  heading(1, "Which project should I document?");
  console.log(chalk.dim("   A folder on this computer, or a link to a GitHub/GitLab repository."));
  const source = normalizeSource(await ask.text(" ", defaults.source ?? process.cwd()));
  let branch: string | undefined;
  if (isRemoteRepo(source)) {
    branch = (await ask.text("  Which branch? (Enter for the main one)")) || undefined;
  }

  // ── Review what's there today, and plan the fix ──────────────────────
  const reviewed = await reviewStep(ask, source, branch, defaults.llm as LLMConfig | undefined);
  const planned = reviewed && "choices" in reviewed ? reviewed.choices : null;

  // ── 2. Which AI (already chosen when a plan was written) ─────────────
  let llm: LLMConfig | undefined;
  if (reviewed) llm = reviewed.llm;
  else {
    heading(2, "Who should write the explanations?");
    llm = await chooseAI(ask, defaults.llm as LLMConfig | undefined);
  }

  // ── 3. Which doc files ───────────────────────────────────────────────
  heading(3, "Which doc files would you like?");
  const current = planned?.outputs ?? choicesFor(defaults.formats);
  const outputs = await ask.checklist<OutputChoice>(
    "",
    OUTPUT_CHOICES.map((c) => ({ label: c.title, value: c.id, checked: current.includes(c.id), hint: c.subtitle })),
    "  Press Enter to continue, or type numbers to switch items on/off (e.g. 2 3)",
  );

  console.log(chalk.dim("   Where should I save them? Each run gets its own folder inside, named by date, branch, commit and AI."));
  const outputRoot = normalizeSource(await ask.text(" ", defaults.outputRoot ?? defaultOutputDir()));

  // ── 4. Comments in the code ──────────────────────────────────────────
  heading(4, "Should the docs also go into your code?");
  const lastComments = planned?.comments ?? toInlineDocsMode(defaults.inlineDocs);
  const comments = await ask.choose(
    "",
    COMMENT_CHOICES.map((c) => ({ label: c.title, value: c.id })),
    Math.max(0, COMMENT_CHOICES.findIndex((c) => c.id === lastComments)),
    { describe: (i) => chalk.dim(`        ${COMMENT_CHOICES[i]!.subtitle}`) },
  );
  // ── 5. Keep them up to date ──────────────────────────────────────────
  let keep: KeepChoice = "manual";
  let ci: CiTarget[] = [];
  if (isRemoteRepo(source)) {
    console.log(chalk.dim("\n   (Automatic updates need the project on this computer — for a repository link, set them up in its CI with `docagent ci init`.)"));
  } else {
    heading(5, "Keep the docs up to date?");
    const repo = path.resolve(source);
    const allowed = await availableTriggers(repo);
    const current = keepChoiceFor((await loadAutoConfig(repo))?.triggers);
    const choices = KEEP_CHOICES.filter((c) => !(allowed.commit && (c.id === "commit" || c.id === "both")));
    if (allowed.commit) console.log(chalk.dim(`   ${allowed.commit} You can still update while you work.`));
    const def = current !== "manual" ? current : allowed.commit ? "manual" : planned ? planned.keep : "commit";
    keep = await ask.choose(
      "",
      choices.map((c) => ({ label: c.title, value: c.id })),
      Math.max(0, choices.findIndex((c) => c.id === def)),
      { describe: (i) => chalk.dim(`        ${choices[i]!.subtitle}`) },
    );
    const answer = await ask.text(`  Also update the docs in CI? Type any of: ${ALL_CI_TARGETS.join(", ")} or all ${chalk.dim("(Enter to skip)")}`);
    const picked = answer.split(/[\s,]+/).filter(Boolean);
    ci = (picked.includes("all") ? ALL_CI_TARGETS : picked.filter((t): t is CiTarget => (ALL_CI_TARGETS as string[]).includes(t)));
  }
  return { source, branch, llm, outputs: outputs.length ? outputs : ["assistant"], comments, outputRoot, keep, ci };
}

/**
 * Before any configuration: show how the project is documented today, then (if
 * wanted) have the AI write a plan to fix it around DocAgent's fixed steps.
 * Following the plan pre-selects the answers to the next questions; the AI
 * picked for the plan is the one used for the docs.
 */
async function reviewStep(ask: Asker, source: string, branch: string | undefined, lastLlm?: LLMConfig): Promise<{ choices: ReturnType<typeof choicesFromPlan>; llm?: LLMConfig } | { llm?: LLMConfig } | null> {
  if (!(await ask.confirm("  Review the existing documentation first? (no AI, a few seconds)", true))) return null;
  let a;
  try {
    a = await assessProject(source, { branch, onStatus: (m) => process.stdout.write(`\r\x1b[2K${chalk.dim(`   ${m}`)}`) });
    process.stdout.write("\r\x1b[2K");
  } catch (error) {
    process.stdout.write("\r\x1b[2K");
    console.log(chalk.yellow(`   Couldn't review the docs: ${error instanceof Error ? error.message : String(error)}`));
    return null;
  }
  printAssessment(a, { plan: false });
  console.log("");
  if (!(await ask.confirm("  Create a plan to fix this? An AI writes it from this review.", true))) return null;

  heading(2, "Who should write the plan and the docs?");
  const llm = await chooseAI(ask, lastLlm);
  process.stdout.write(chalk.dim(llm ? "   Writing the plan… " : "   Putting the plan together… "));
  const plan = await createFixPlan(a, llm);
  process.stdout.write("\r\x1b[2K");
  printFixPlan(plan);
  console.log(chalk.dim(`\n  A first full run takes up to ${a.aiRequests.toLocaleString()} AI requests; later runs only redo what changed.`));
  const ours = plan.steps.filter((s) => s.who === "docagent");
  console.log("");
  if (!ours.length || !(await ask.confirm("  Follow this plan? DocAgent's steps become the suggested answers below.", true))) return { llm };
  return { choices: choicesFromPlan(plan.steps, ours.map((s) => s.id)), llm };
}

/** "Ready to go" — the last screen before any AI request is made. */
export async function confirmPlan(ask: Asker, s: PlanSummary): Promise<boolean> {
  console.log("");
  console.log(chalk.bold("  Ready to go"));
  row("Project", `${s.projectName} ${chalk.dim(`· ${s.projectSize}`)}`);
  row("AI", s.ai);
  if (s.time) {
    const reused = s.reused ? chalk.dim(` · ${s.reused.toLocaleString()} already done last time`) : "";
    row("Time", `${s.time} ${chalk.dim(`(up to ${s.aiRequests.toLocaleString()} AI answers)`)}${reused}`);
  } else if (s.reused) {
    row("Time", `a few seconds ${chalk.dim("— nothing changed since last time")}`);
  } else {
    row("Time", "a few seconds");
  }
  row("You get", s.creates.join(", "));
  row("Saved in", `${s.outputDir}${s.continuing ? chalk.dim(" (continuing where the last run stopped)") : ""}`);
  if (s.tip) console.log(chalk.yellow(`\n  💡 ${s.tip}`));
  console.log("");
  return ask.confirm("  Start?", true);
}

export { formatsFor };

// ─── AI choice ───────────────────────────────────────────────────────────────

const CONFIGURE = "\0configure";
const BACK = "\0back";

/**
 * "Ready to use" lists what was found on this computer and account; everything
 * else is one step away under "Configure another provider…".
 */
async function chooseAI(ask: Asker, last?: LLMConfig): Promise<LLMConfig | undefined> {
  let options = await lookAround();

  for (;;) {
    const available = options.filter((o) => o.section === "available");
    const other = options.filter((o) => o.section === "other");
    const def = pickDefaultAi(options, last);
    const items = [
      ...available.map((o) => ({ label: o.title, value: o.id, hint: `${statusMark(o)} ${o.statusText}`, group: "Ready to use" })),
      ...(other.length ? [{ label: "Configure another provider…", value: CONFIGURE, hint: other.map((o) => shortName(o)).join(", "), group: "Other providers" }] : []),
    ];
    const describe = (i: number) => {
      const o = available[i];
      return o ? chalk.dim(`        ${o.subtitle}`) : "";
    };
    if (available.length === 1) console.log(chalk.dim("   No AI found on this computer or account yet — pick “Configure another provider…” to set one up."));
    let id: string = await ask.choose("", items, Math.max(0, available.findIndex((o) => o.id === def)), { describe });

    if (id === CONFIGURE) {
      id = await ask.choose("  Which provider?", [
        ...other.map((o) => ({ label: o.title, value: o.id, hint: `${statusMark(o)} ${o.statusText}` })),
        { label: "← Back", value: BACK },
      ], 0, { describe: (i) => (other[i] ? chalk.dim(`        ${other[i]!.subtitle}`) : "") });
      if (id === BACK) continue;
    }
    if (id === "none") return undefined;
    const option = options.find((o) => o.id === id)!;

    const ready = await finishSetup(ask, option);
    if (!ready) { options = await lookAround(); continue; }

    const config = await connectionDetails(ask, option, last);
    if (!config) { options = await lookAround(); continue; }

    process.stdout.write(chalk.dim("   Testing the connection… "));
    const problem = await testConnection(config);
    if (!problem) {
      console.log(chalk.green("✓ it works"));
      return config;
    }
    console.log(chalk.red("✗"));
    console.log(chalk.yellow(`\n   ${problem.split("\n").join("\n   ")}\n`));
    const next = await ask.choose("  What now?", [
      { label: "Pick again", value: "retry" as const },
      { label: "Continue without AI", value: "none" as const },
    ]);
    if (next === "none") return undefined;
    last = config;
    options = await lookAround();
  }
}

async function lookAround(): Promise<AiOption[]> {
  process.stdout.write(chalk.dim("   Looking for AIs on this computer and your accounts… "));
  const options = await detectAiOptions();
  process.stdout.write("\r\x1b[2K");
  return options;
}

/** Offer to do the setup steps DocAgent can do itself (start Ollama, download a model); explain the rest. */
async function finishSetup(ask: Asker, option: AiOption): Promise<boolean> {
  if (option.status === "ready") return true;
  if (option.fix === "start-ollama") {
    if (!(await ask.confirm("  Start Ollama now?", true))) return false;
    process.stdout.write(chalk.dim("   Starting… "));
    try { await startOllama(); console.log(chalk.green("✓")); } catch (e) { console.log(chalk.red(`✗ ${(e as Error).message}`)); return false; }
    const models = await listModels("ollama").catch(() => []);
    if (models.length) return true;
    return downloadModel(ask);
  }
  if (option.fix === "download-model") return downloadModel(ask);
  // Anything that can be filled in here (API key, server address) is asked next.
  if (option.fields?.some((f) => f === "apiKey" || f === "baseUrl")) return true;
  if (option.help) {
    console.log(chalk.yellow(`\n   ${option.help.text}`));
    if (option.help.link) console.log(`   ${chalk.underline(option.help.link)}`);
    console.log("");
  }
  return false;
}

async function downloadModel(ask: Asker): Promise<boolean> {
  const { id, size } = RECOMMENDED_OLLAMA_MODEL;
  if (!(await ask.confirm(`  Download the recommended AI model (${id}, ${size})? This happens once.`, true))) return false;
  let last = -1;
  try {
    await downloadOllamaModel(id, (pct) => {
      if (pct === last) return;
      last = pct;
      process.stdout.write(`\r\x1b[2K   Downloading… ${pct}%`);
    });
    console.log(chalk.green("  ✓ done"));
    return true;
  } catch (e) {
    console.log(chalk.red(`\n   ${(e as Error).message}`));
    return false;
  }
}

/** Ask for whatever the option still needs (region, server address, API key), then the model. */
async function connectionDetails(ask: Asker, option: AiOption, last?: LLMConfig): Promise<LLMConfig | null> {
  const provider = option.provider as ProviderName;
  const previous = last?.provider === provider ? last : undefined;
  const fields = option.fields ?? [];
  const config: LLMConfig = { provider, model: "", ...option.preset };

  if (fields.includes("region")) {
    const known = previous?.region ?? (process.env["AWS_REGION"] || process.env["AWS_DEFAULT_REGION"] ? defaultRegion() : undefined);
    config.region = known ?? await ask.text("  Which AWS region?", "us-east-1");
  }
  if (fields.includes("baseUrl")) {
    const url = await ask.text("  Server address (e.g. http://localhost:1234/v1):", previous?.baseUrl ?? "");
    if (!url) return null;
    config.baseUrl = url;
  }
  if (fields.includes("apiKey")) {
    const optional = option.id === "custom";
    const envName = API_KEY_ENV[provider];
    if (envName && !optional) config.apiKeyEnv = envName;
    const key = await ask.text(optional
      ? `  API key ${chalk.dim("(press Enter if the server doesn't need one)")}:`
      : `  Paste your API key ${chalk.dim("(used for this run only — never saved)")}:`);
    if (key) config.apiKey = key;
    else if (!optional) return null;
    if (key && envName && !optional) console.log(chalk.dim(`   Tip: to skip this next time, add  export ${envName}=…  to your shell profile.`));
  } else if (API_KEY_ENV[provider] && !config.baseUrl) {
    config.apiKeyEnv = API_KEY_ENV[provider];
  }

  let models = option.models;
  if (!models) {
    process.stdout.write(chalk.dim("   Looking up the models you can use… "));
    models = await listModels(provider, config).catch(() => [] as ModelOption[]);
    process.stdout.write("\r\x1b[2K");
  }
  if (provider === "ollama" && !models.length) return null;
  config.model = models.length === 1 && provider === "ollama"
    ? models[0]!.id
    : await pickModel(ask, models, previous?.model ?? (config.baseUrl ? undefined : PROVIDER_DEFAULTS[provider].model));
  return config.model ? config : null;
}

const OTHER = "\0other";

async function pickModel(ask: Asker, models: ModelOption[], current?: string): Promise<string> {
  if (!models.length) return ask.text("  Which model? Type its name or ID:", current ?? "");
  const options = [...models.map((m) => ({ label: m.title, value: m.id, hint: [m.recommended ? "recommended" : "", m.subtitle ?? ""].filter(Boolean).join(" · ") })),
    { label: "Another model…", value: OTHER, hint: "type its name or ID" }];
  let def = options.findIndex((o) => o.value === current);
  if (def < 0) def = Math.max(0, models.findIndex((m) => m.recommended));
  const chosen = await ask.choose("  Which model?", options, def);
  if (chosen !== OTHER) return chosen;
  return ask.text("  Model name or ID:", current ?? models[0]?.id ?? "");
}

// ─── Formatting ──────────────────────────────────────────────────────────────

function heading(n: number, text: string): void {
  console.log(`\n${chalk.cyan(`  ${["①", "②", "③", "④", "⑤"][n - 1]}`)} ${chalk.bold(text)}`);
}

function row(label: string, value: string): void {
  console.log(`  ${chalk.dim(label.padEnd(9))} ${value}`);
}

/** "AWS", "Anthropic", "your own server"… for the one-line list of other providers. */
function shortName(o: AiOption): string {
  if (o.id === "custom") return "your own server";
  if (o.provider === "ollama") return "Ollama";
  if (o.provider === "bedrock") return "AWS";
  return o.title.replace(/^Claude with an /, "").replace(/ API key$/, "");
}

function statusMark(o: AiOption): string {
  return o.status === "ready" ? chalk.green("✓") : o.status === "fixable" ? chalk.yellow("•") : chalk.dim("○");
}
