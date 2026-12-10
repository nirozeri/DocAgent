import path from "node:path";
import type { InlineDocsMode, LLMConfig, OutputFormat, Reporter, ResolvedConfig } from "../models/index.js";
import { loadConfig, toInlineDocsMode } from "../config/index.js";
import { DocumentationEngine, type EngineResult, type RunPlan } from "../engine.js";
import { isRemoteRepo, resolveSource, type ResolvedSource } from "../source/index.js";
import { loadUserSettings, saveUserSettings } from "../config/user-settings.js";
import { aiLabel, paramBillions } from "./ai.js";
import { upsertProject } from "./projects.js";
import { chooseRunFolder, markLatest, writeRun, readRun, type RunFolder, type RunRecord, type RunTrigger } from "./runs.js";
import { humanDuration } from "./progress.js";
import { CODEX_SECONDS_PER_ANSWER } from "../llm/codex.js";

/**
 * The steps both front ends (terminal and browser) share: turn the user's
 * choices into a ready-to-run engine, describe the plan in plain words, and
 * remember settings and measured speed afterwards.
 */

// ─── What to create ──────────────────────────────────────────────────────────

export type OutputChoice = "assistant" | "website" | "markdown" | "readme";

export const OUTPUT_CHOICES: Array<{ id: OutputChoice; title: string; subtitle: string; defaultOn: boolean }> = [
  { id: "assistant", title: "Docs for AI assistants", subtitle: "AGENTS.md and llms.txt — give them to Claude, Copilot or Cursor so they understand your project right away.", defaultOn: true },
  { id: "website", title: "A website you can browse", subtitle: "Opens in your browser. Easy to read and share.", defaultOn: true },
  { id: "markdown", title: "Markdown files", subtitle: "For GitHub, a wiki or a docs site.", defaultOn: false },
  { id: "readme", title: "A README draft", subtitle: "Written from the docs — what the project is, how to run it, how it's organised. You edit it and save it as README.md; your current README isn't changed.", defaultOn: false },
];

/** Where the explanations of functions and classes go. The doc files above are made either way. */
export const COMMENT_CHOICES: Array<{ id: InlineDocsMode; title: string; subtitle: string }> = [
  { id: "off", title: "Only in new doc files", subtitle: "Your code isn't changed. The docs live in their own folder." },
  { id: "branch", title: "Also as comments in the code, on a new git branch", subtitle: "Each function and class gets a doc comment in its language's usual style. Your current branch isn't touched — review the new branch and merge it when you're happy." },
  { id: "direct", title: "Also as comments in the code, written straight into your files", subtitle: "You see them right away. Nothing is committed — review with git diff, undo with git checkout." },
];

export function formatsFor(choices: OutputChoice[]): OutputFormat[] {
  const formats: OutputFormat[] = ["knowledge"];
  if (choices.includes("assistant")) formats.push("llms-txt", "agents-md");
  if (choices.includes("markdown")) formats.push("markdown");
  if (choices.includes("website")) formats.push("html");
  if (choices.includes("readme")) formats.push("readme");
  return formats;
}

export function choicesFor(formats: OutputFormat[] | undefined): OutputChoice[] {
  if (!formats?.length) return OUTPUT_CHOICES.filter((c) => c.defaultOn).map((c) => c.id);
  const out: OutputChoice[] = [];
  if (formats.includes("agents-md") || formats.includes("llms-txt")) out.push("assistant");
  if (formats.includes("html")) out.push("website");
  if (formats.includes("markdown")) out.push("markdown");
  if (formats.includes("readme")) out.push("readme");
  return out;
}

export { toInlineDocsMode };

/**
 * Ready-made answers to "what to create" and "should the code change", so a
 * first run is one choice instead of two. Anything else is "custom".
 */
export type PresetId = "recommended" | "ai" | "comments";

export const PRESETS: Array<{ id: PresetId; title: string; subtitle: string; outputs: OutputChoice[]; comments: InlineDocsMode }> = [
  { id: "recommended", title: "Docs for people and AI", subtitle: "AGENTS.md, llms.txt and a website. Your code isn't changed.", outputs: ["assistant", "website"], comments: "off" },
  { id: "ai", title: "Only for AI assistants", subtitle: "AGENTS.md and llms.txt for Claude, Copilot, Cursor and other coding agents. Your code isn't changed.", outputs: ["assistant"], comments: "off" },
  { id: "comments", title: "Docs + comments in the code", subtitle: "Also adds a doc comment to every function and class, on a new git branch you review and merge.", outputs: ["assistant", "website"], comments: "branch" },
];

/** The preset these choices match, or "custom". */
export function presetFor(outputs: OutputChoice[], comments: InlineDocsMode): PresetId | "custom" {
  const same = (a: OutputChoice[], b: OutputChoice[]) => a.length === b.length && a.every((x) => b.includes(x));
  return PRESETS.find((p) => p.comments === comments && same(p.outputs, outputs))?.id ?? "custom";
}

/** How the docs stay up to date after this run. */
export type KeepChoice = "manual" | "commit" | "save" | "both";

export const KEEP_CHOICES: Array<{ id: KeepChoice; title: string; subtitle: string }> = [
  { id: "commit", title: "After every commit", subtitle: "Recommended. Runs in the background after each commit, pull and rebase — your commits aren't slowed down, and only changed code goes to the AI. Each commit gets its own run folder." },
  { id: "save", title: "While I work", subtitle: "A few seconds after you stop changing files. Keeps one live folder (\"working\") current and never touches your code. Best with a free AI on this computer." },
  { id: "both", title: "Both", subtitle: "Live docs while you work, plus a run folder for every commit." },
  { id: "manual", title: "Only when I run DocAgent", subtitle: "Nothing runs on its own." },
];

export function keepTriggers(choice: KeepChoice): Array<"commit" | "save"> {
  return choice === "both" ? ["commit", "save"] : choice === "manual" ? [] : [choice];
}

export function keepChoiceFor(triggers: Array<"commit" | "save"> | undefined): KeepChoice {
  const t = new Set(triggers ?? []);
  return t.has("commit") && t.has("save") ? "both" : t.has("commit") ? "commit" : t.has("save") ? "save" : "manual";
}

// ─── Where the code is ───────────────────────────────────────────────────────

/** Accept "github.com/org/repo" as well as full URLs, and trim stray quotes from pasted paths. */
export function normalizeSource(input: string): string {
  let s = input.trim().replace(/^["']|["']$/g, "");
  if (/^(www\.)?(github\.com|gitlab\.com|bitbucket\.org)\//i.test(s)) s = `https://${s.replace(/^www\./i, "")}`;
  if (s.startsWith("~/")) s = path.join(process.env["HOME"] ?? "", s.slice(2));
  return s;
}

// ─── Preparing a run ─────────────────────────────────────────────────────────

export interface RunRequest {
  source: string;
  branch?: string;
  /** undefined → the AI from --config, else the last-used AI. A repo's own .docagent.yml never picks it. */
  llm?: LLMConfig;
  formats?: OutputFormat[];
  inlineDocs?: InlineDocsMode;
  /** What started this run (recorded in run.json). "save" runs update the watcher's `working` folder. */
  trigger?: RunTrigger;
  /** For automatic commit runs: keep code comments on one rolling branch (docagent/docs-<branch>). */
  rollingBranch?: boolean;
  /** Use this branch for code comments, moving it to each new docs commit (e.g. in CI). */
  docsBranch?: string;
  outputDir?: string;
  configFile?: string;
  include?: string[];
  exclude?: string[];
  concurrency?: number;
  fresh?: boolean;
  ci?: boolean;
  quiet?: boolean;
  verbose?: boolean;
}

export interface PreparedRun {
  /** The location as the user gave it (path or git URL). */
  source: string;
  /** This run's own folder inside the output folder. */
  folder: RunFolder;
  trigger: RunTrigger;
  engine: DocumentationEngine;
  config: ResolvedConfig;
  resolved: ResolvedSource;
  plan: RunPlan;
  summary: PlanSummary;
  /**
   * The formats as chosen, before formats that others need are added (llms.txt
   * links into the Markdown tree). Remembered as the user's choice, so "AI
   * assistant files" doesn't come back as "AI assistant files + Markdown".
   */
  chosenFormats: OutputFormat[];
}

/** Everything shown on the "Ready to go" screen. */
export interface PlanSummary {
  /** Settings in the project's own config that were ignored (see loadRepoConfig). */
  notices?: string[];
  projectName: string;
  projectSize: string;
  ai: string;
  /** e.g. "about 12 minutes" — undefined when nothing needs the AI. */
  time?: string;
  timeSeconds: number;
  aiRequests: number;
  reused: number;
  creates: string[];
  /** This run's own folder. */
  outputDir: string;
  /** The folder the user chose; holds a folder per project, and in it one per run. */
  outputRoot: string;
  /** True when an unfinished run is being continued in its folder. */
  continuing: boolean;
  /** Plain-language advice, e.g. for very long local runs. */
  tip?: string;
}

export async function prepareRun(req: RunRequest, opts: { reporters?: Reporter[]; onStatus?: (msg: string) => void } = {}): Promise<PreparedRun> {
  const settings = loadUserSettings();
  const source = normalizeSource(req.source);
  const resolved = await resolveSource(source, { branch: req.branch, onStatus: opts.onStatus });

  const config = await loadConfig({
    repoPath: resolved.repoPath,
    source,
    branch: req.branch,
    outputDir: req.outputDir ?? settings.outputRoot,
    configFile: req.configFile,
    formats: req.formats ?? settings.formats,
    exclude: req.exclude,
    include: req.include,
    ci: req.ci,
    verbose: req.verbose,
    quiet: req.quiet,
    concurrency: req.concurrency,
    inlineDocs: req.inlineDocs,
    fresh: req.fresh,
  });
  // Precedence: this run's choice > --config file > last-used settings. The repo's own
  // .docagent.yml can only tune the model of the AI chosen here, never choose one.
  config.llm = req.configFile
    ? pickLLM(req.llm ?? config.llm, undefined, settings.llm)
    : pickLLM(req.llm, config.llm, settings.llm);
  config.repoMeta = { remoteUrl: resolved.remoteUrl, branch: resolved.branch, commit: resolved.commit, cloned: resolved.cloned };

  // config.outputDir is the folder the user chose; this run writes into its own dated folder inside it.
  const outputRoot = config.outputDir;
  const project = resolved.cloned ? repoSlug(source) : path.basename(resolved.repoPath);
  const folder = await chooseRunFolder(outputRoot, project, { branch: resolved.branch, commit: resolved.commit, llm: config.llm }, { fresh: config.fresh, working: req.trigger === "save" });
  config.outputDir = folder.dir;
  config.previousDir = folder.previousDir;
  const inside = path.relative(resolved.repoPath, outputRoot);
  if (inside && !inside.startsWith("..") && !path.isAbsolute(inside)) config.exclude = [...config.exclude, inside, `${inside}/**`];

  if (req.docsBranch) config.inlineBranch = req.docsBranch;
  else if (req.rollingBranch && resolved.branch && resolved.branch !== "HEAD") config.inlineBranch = `docagent/docs-${resolved.branch}`;

  const engine = new DocumentationEngine(config, { reporters: opts.reporters });
  opts.onStatus?.("Reading your code…");
  const plan = await engine.prepare();
  return { source, folder, trigger: req.trigger ?? "manual", engine, config, resolved, plan, summary: summarize(plan, config, resolved, source, folder), chosenFormats: req.formats ?? settings.formats ?? config.formats };
}

function summarize(plan: RunPlan, config: ResolvedConfig, resolved: ResolvedSource, source: string, folder: RunFolder): PlanSummary {
  const seconds = config.llm ? estimateSeconds(plan.pendingAiRequests, config.llm, config.concurrency) : 0;
  const local = config.llm?.provider === "ollama";
  const creates: string[] = [];
  if (config.formats.includes("agents-md") || config.formats.includes("llms-txt")) creates.push("docs for AI assistants");
  if (config.formats.includes("html")) creates.push("a website");
  if (config.formats.includes("markdown")) creates.push("Markdown files");
  if (config.formats.includes("readme")) creates.push("a README draft");
  if (config.inlineDocs === "branch") creates.push("code comments on a new git branch");
  if (config.inlineDocs === "direct") creates.push("code comments in your files");
  if (!creates.length) creates.push("knowledge.json");

  return {
    projectName: resolved.cloned ? repoSlug(source) : path.basename(resolved.repoPath),
    projectSize: `${count(plan.files, "file")}, ${count(plan.functions, "function")}${plan.classes ? `, ${count(plan.classes, "class", "classes")}` : ""}`,
    ai: aiLabel(config.llm),
    time: config.llm && plan.pendingAiRequests > 0 ? humanDuration(seconds) : undefined,
    timeSeconds: seconds,
    aiRequests: config.llm ? plan.pendingAiRequests : 0,
    reused: plan.reusedFromPreviousRun,
    creates,
    outputDir: config.outputDir,
    outputRoot: path.dirname(folder.projectDir),
    continuing: folder.continuing,
    tip: local && seconds > 30 * 60
      ? "That's a long time for an AI on this computer. A cloud AI (Claude) would usually finish in a fraction of the time."
      : undefined,
    notices: config.notices,
  };
}

/**
 * The AI for this run. `fromRepo` is the scanned repository's config: already reduced to
 * model tuning by repoSafeConfig, and applied only when it's meant for the chosen provider.
 */
export function pickLLM(fromCaller: LLMConfig | undefined, fromRepo: LLMConfig | undefined, fromSettings: LLMConfig | undefined): LLMConfig | undefined {
  const chosen = fromCaller ?? fromSettings;
  if (!chosen || chosen.provider === "none") return undefined;
  const sameProvider = (c: LLMConfig | undefined) => c && (!c.provider || c.provider === chosen.provider) ? c : undefined;
  const settingsBase = fromSettings?.provider === chosen.provider ? fromSettings : undefined;
  const repoTuning = sameProvider(fromRepo);
  // Repo tuning fills gaps only; endpoint and credential fields can't come from it (repoSafeConfig drops them).
  const tuning = repoTuning ? stripEmpty({ model: repoTuning.model, maxTokens: repoTuning.maxTokens, temperature: repoTuning.temperature, totalBudget: repoTuning.totalBudget, maxConsecutiveFailures: repoTuning.maxConsecutiveFailures }) : {};
  return { ...settingsBase, ...tuning, ...stripEmpty(chosen), provider: chosen.provider } as LLMConfig;
}

function stripEmpty<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== "")) as Partial<T>;
}

export function repoSlug(source: string): string {
  return isRemoteRepo(source) ? (source.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).pop() ?? "repo") : path.basename(path.resolve(source));
}

function count(n: number, one: string, many = `${one}s`): string {
  return `${n.toLocaleString()} ${n === 1 ? one : many}`;
}

// ─── Time estimate ───────────────────────────────────────────────────────────

/** Typical answer time for a cloud model with one request in flight. */
const CLOUD_SECONDS_PER_ANSWER = 9;

/**
 * Seconds the AI part of a run will take. Uses the speed measured on earlier
 * runs with the same model; otherwise a rough guess from the model size.
 */
export function estimateSeconds(requests: number, llm: LLMConfig, concurrency: number, speeds = loadUserSettings().speeds): number {
  if (requests <= 0) return 0;
  const measured = speeds?.[speedKey(llm)];
  if (measured) return Math.round(requests * measured);
  if (llm.provider === "ollama") {
    // Local models answer one at a time; measured: 1.5b ≈ 3s, 7b ≈ 10s per answer.
    const b = paramBillions(llm.model) ?? 7;
    return Math.round(requests * (1 + 1.3 * b));
  }
  const perAnswer = llm.provider === "codex" ? CODEX_SECONDS_PER_ANSWER : CLOUD_SECONDS_PER_ANSWER;
  return Math.round((requests * perAnswer) / Math.max(1, concurrency));
}

function speedKey(llm: LLMConfig): string {
  return `${llm.provider}:${llm.model}`;
}

/** Remember this run's choices (never secrets) and how fast the AI answered. */
/**
 * Run the engine and keep the run traceable: run.json is written when it starts
 * (so an interrupted run is recognisable) and when it ends, and `latest` is moved to it.
 */
export async function executeRun(run: PreparedRun): Promise<EngineResult> {
  const { config, resolved, folder } = run;
  const earlier = folder.continuing ? await readRun(folder.dir) : null;
  const segmentStart = Date.now();
  const before = earlier?.activeSeconds ?? (earlier?.finishedAt ? Math.max(0, Math.round((Date.parse(earlier.finishedAt) - Date.parse(earlier.startedAt)) / 1000)) : 0);
  const record: RunRecord = {
    project: path.basename(folder.projectDir),
    source: resolved.cloned ? run.source : resolved.repoPath,
    branch: resolved.branch,
    commit: resolved.commit,
    ai: aiLabel(config.llm),
    model: config.llm?.model || undefined,
    startedAt: earlier?.startedAt ?? new Date().toISOString(),
    status: "running",
    trigger: run.trigger,
    files: run.plan.files,
    aiRequests: run.plan.pendingAiRequests,
    reusedFrom: folder.previousDir && folder.previousDir !== folder.dir ? path.basename(folder.previousDir) : earlier?.reusedFrom,
  };
  await writeRun(folder.dir, record).catch(() => undefined);
  if (folder.kind === "dated") await markLatest(folder);
  const project = {
    name: record.project,
    source: record.source,
    remote: resolved.cloned,
    branch: resolved.cloned ? resolved.branch : undefined,
    outputRoot: path.dirname(folder.projectDir),
    llm: config.llm,
    formats: run.chosenFormats,
    inlineDocs: config.inlineDocs,
  };
  await upsertProject({ ...project, lastRunAt: record.startedAt }).catch(() => undefined);
  const result = await run.engine.execute();
  const finishedAt = new Date().toISOString();
  const activeSeconds = before + Math.round((Date.now() - segmentStart) / 1000);
  await writeRun(folder.dir, { ...record, status: result.status, finishedAt, activeSeconds }).catch(() => undefined);
  await upsertProject({ ...project, lastRunAt: finishedAt }).catch(() => undefined);
  return result;
}

export function rememberRun(
  run: PreparedRun,
  result: EngineResult,
  measured?: { secondsPerAnswer?: number; answers: number },
  opts: { saveChoices?: boolean } = {},
): void {
  const settings = loadUserSettings();
  const { config, resolved } = run;
  const speeds = { ...settings.speeds };
  const measuredSecondsPerAnswer = measured?.secondsPerAnswer;
  if (config.llm && measuredSecondsPerAnswer && (measured?.answers ?? 0) >= 10 && result.status !== "failed") {
    const key = speedKey(config.llm);
    speeds[key] = speeds[key] ? (speeds[key]! + measuredSecondsPerAnswer) / 2 : measuredSecondsPerAnswer;
  }
  if (opts.saveChoices === false) {
    saveUserSettings({ ...settings, speeds });
    return;
  }
  saveUserSettings({
    source: resolved.cloned ? run.source : resolved.repoPath,
    outputRoot: path.dirname(run.folder.projectDir),
    llm: config.llm ?? { provider: "none", model: "" },
    formats: run.chosenFormats,
    inlineDocs: config.inlineDocs,
    speeds,
  });
}
