import fsp from "node:fs/promises";
import path from "node:path";
import type { ExecutionResult, FileManifest, KnowledgeGraph, ParsedFile, Reporter, ResolvedConfig } from "./models/index.js";
import { discover } from "./discovery/index.js";
import { ReporterRegistry, createEvent } from "./reporters/index.js";
import { LogReporter } from "./reporters/log-reporter.js";
import { JsonReporter } from "./reporters/json-reporter.js";
import { RunLogCollector } from "./reporters/run-log-collector.js";
import { createLLMProvider, CircuitBreakerError, type LLMProvider } from "./llm/index.js";
import { ParserRegistry } from "./parsers/index.js";
import { mapConcurrent } from "./concurrency.js";
import { executeInfraPass } from "./passes/infrastructure.js";
import { executeApiPass } from "./passes/api.js";
import { collectSolutionFacts, createKnowledgeGraph, estimatePendingCalls, summarizeGraph, PausedError } from "./knowledge/index.js";
import type { SolutionFacts } from "./knowledge/prompts.js";
import { writeOutputs, loadPreviousGraph, renderAgentsMd, renderLlmsFullTxt } from "./outputs/index.js";
import { writeInlineDocs, type InlineDocsResult } from "./inline/index.js";
import { writeReadmeDraft, type ReadmeDraftResult } from "./outputs/readme.js";
import { VERSION } from "./version.js";

export interface EngineOptions {
  /** Inject a provider (tests); otherwise created from config.llm. */
  llm?: LLMProvider;
  /** Extra listeners for progress events (the terminal display, the browser UI). */
  reporters?: Reporter[];
}

/** What a run will do — shown to the user before any AI request is made. */
export interface RunPlan {
  files: number;
  modules: number;
  classes: number;
  functions: number;
  /** Upper bound on AI requests (unchanged parts are reused from the previous run). */
  pendingAiRequests: number;
  reusedFromPreviousRun: number;
}

interface Prepared {
  manifest: FileManifest;
  graph: KnowledgeGraph;
  sources: Map<string, string>;
  facts: SolutionFacts;
  previous: KnowledgeGraph | null;
  errors: ExecutionResult["errors"];
  plan: RunPlan;
}

export interface EngineResult extends ExecutionResult {
  outputDir: string;
  writtenFiles: string[];
  inlineDocs?: InlineDocsResult;
  readmeDraft?: ReadmeDraftResult;
}

/**
 * Orchestrates a run: discover → parse → build knowledge graph → summarize
 * bottom-up (reusing unchanged docs from the previous run) → write outputs →
 * optionally commit in-code docs to a new git branch.
 */
export class DocumentationEngine {
  private config: ResolvedConfig;
  private reporters = new ReporterRegistry();
  private runLogCollector: RunLogCollector | null = null;
  private llm: LLMProvider;
  private prepared: Prepared | null = null;
  private extraReporters: Reporter[];
  private abort = new AbortController();

  constructor(config: ResolvedConfig, options: EngineOptions = {}) {
    this.config = config;
    this.llm = options.llm ?? createLLMProvider(config.llm);
    this.extraReporters = options.reporters ?? [];
    this.llm.onEvent = (type, data) => this.reporters.emit(createEvent(type, data));
  }

  /**
   * Stop before the next AI request. Finished work is saved, and the next run
   * with the same settings continues from there. execute() resolves with status "paused".
   */
  pause(): void {
    this.abort.abort();
  }

  async execute(): Promise<EngineResult> {
    const startTime = new Date().toISOString();
    await fsp.mkdir(this.config.outputDir, { recursive: true });
    this.initReporters();

    let graph: KnowledgeGraph | null = null;
    const checkpoint = async () => { if (graph) await this.saveGraph(graph); };

    try {
      const prep = this.prepared ?? await this.analyze();
      graph = prep.graph;
      const { manifest, sources, facts, previous, errors } = prep;
      const { plan } = prep;
      this.reporters.emit(createEvent("run:start", {
        totalFiles: manifest.files.length,
        aiRequests: plan.pendingAiRequests,
        usesAi: this.llm.name !== "none",
        counts: { read: plan.files, functions: plan.functions, classes: plan.classes, files: plan.files, folders: plan.modules, overview: 1 },
      }));

      const stats = await summarizeGraph(graph, {
        llm: this.llm,
        concurrency: this.config.concurrency,
        sources,
        facts,
        previous,
        reporters: this.reporters,
        onCheckpoint: checkpoint,
        signal: this.abort.signal,
      });
      graph.stats.llmCalls = stats.llmCalls;
      graph.stats.reusedFromCache = stats.reusedFromCache;

      this.reporters.emit(createEvent("render:start"));
      await this.saveGraph(graph);
      const writtenFiles = await writeOutputs(graph, this.config.outputDir, this.config.formats);
      let readmeDraft: ReadmeDraftResult | undefined;
      if (this.config.formats.includes("readme")) {
        readmeDraft = await writeReadmeDraft(graph, facts, this.config.outputDir, { llm: this.llm, previous, previousDir: this.config.previousDir ?? this.config.outputDir });
        writtenFiles.push(readmeDraft.file);
      }

      let inlineDocs: InlineDocsResult | undefined;
      if (this.config.inlineDocs !== "off") {
        inlineDocs = await writeInlineDocs(graph, {
          repoPath: this.config.repoPath,
          mode: this.config.inlineDocs,
          expected: sources,
          branchName: this.config.inlineBranch,
          replaceBranch: Boolean(this.config.inlineBranch),
          extraFiles: [
            { path: "AGENTS.md", content: renderAgentsMd(graph) },
            { path: "docs/ai/llms-full.txt", content: renderLlmsFullTxt(graph), overwrite: true },
          ],
          commitMessage: "docs: add AI-generated documentation [docagent]",
        });
      }
      this.reporters.emit(createEvent("render:complete"));

      const result = this.buildResult(startTime, manifest, errors, writtenFiles, inlineDocs);
      result.readmeDraft = readmeDraft;
      result.tokenUsage = this.llm.getTokenUsage();
      this.reporters.emit(createEvent("run:complete", { result }));
      await this.reporters.finalize(result);

      // HTML run log needs the finalized event stream
      if (this.runLogCollector && this.config.formats.includes("html")) {
        await writeOutputs(graph, this.config.outputDir, ["html"], this.runLogCollector.getLog());
      }
      return result;
    } catch (error) {
      const paused = error instanceof PausedError;
      let message = error instanceof Error ? error.message : String(error);
      if (paused || error instanceof CircuitBreakerError) await checkpoint().catch(() => undefined);
      if (error instanceof CircuitBreakerError) {
        message = `The AI stopped answering (${error.consecutiveFailures} times in a row). Your progress is saved — start again to continue where it stopped.\nLast error: ${error.lastError}`;
      }
      const result: EngineResult = {
        status: paused ? "paused" : "failed",
        startTime,
        endTime: new Date().toISOString(),
        duration: "0s",
        files: { total: 0, documented: 0, skipped: 0 },
        errors: paused ? [] : [{ file: "", pass: 0, error: message, timestamp: new Date().toISOString() }],
        coverage: 0,
        passes: {},
        outputDir: this.config.outputDir,
        writtenFiles: [],
      };
      this.reporters.emit(paused ? createEvent("run:paused") : createEvent("run:error", { error: message }));
      await this.reporters.finalize(result);
      return result;
    }
  }

  /**
   * Read and analyse the repo without calling the AI, so the user can see
   * the size of the job first. execute() reuses this work.
   */
  async prepare(): Promise<RunPlan> {
    this.prepared = await this.analyze();
    return this.prepared.plan;
  }

  /** The code map built by prepare() — before any AI request (existing comments only). */
  get analyzedGraph(): KnowledgeGraph | null {
    return this.prepared?.graph ?? null;
  }

  private async analyze(): Promise<Prepared> {
    const manifest = await discover(this.config);
    const { parsedFiles, sources, errors } = await this.parseAll(manifest);
    const infra = await executeInfraPass(manifest);
    const api = executeApiPass(parsedFiles);
    const facts = await collectSolutionFacts(this.config.repoPath, parsedFiles, infra, api, repoName(this.config));

    const graph = createKnowledgeGraph({
      repoRoot: this.config.repoPath,
      parsedFiles,
      sources,
      facts,
      infra,
      api,
      version: VERSION,
      repoMeta: this.config.repoMeta,
      llm: this.llm.name !== "none" ? { provider: this.llm.name, model: this.llm.model } : undefined,
    });

    const previous = this.config.fresh ? null : await loadPreviousGraph(this.config.previousDir ?? this.config.outputDir);
    const { pending, reusable } = estimatePendingCalls(graph, previous);
    const plan: RunPlan = {
      files: graph.stats.files,
      modules: graph.stats.modules,
      classes: graph.stats.classes,
      functions: graph.stats.functions,
      pendingAiRequests: this.llm.name === "none" ? 0 : pending,
      reusedFromPreviousRun: reusable,
    };
    return { manifest, graph, sources, facts, previous, errors, plan };
  }

  private async parseAll(manifest: FileManifest): Promise<{ parsedFiles: ParsedFile[]; sources: Map<string, string>; errors: ExecutionResult["errors"] }> {
    const parser = new ParserRegistry();
    const sources = new Map<string, string>();
    const errors: ExecutionResult["errors"] = [];
    this.reporters.emit(createEvent("pass:start", { pass: 0, name: "Reading code", total: manifest.files.length }));

    const parsed = await mapConcurrent(manifest.files, 8, async (file) => {
      this.reporters.emit(createEvent("file:start", { file: file.path }));
      try {
        sources.set(file.path, await fsp.readFile(file.absolutePath, "utf-8"));
        const result = await parser.parse(file);
        if (result.error) errors.push({ file: file.path, pass: 0, error: result.error, timestamp: new Date().toISOString() });
        this.reporters.emit(createEvent("file:complete", { file: file.path }));
        return result;
      } catch (error) {
        errors.push({ file: file.path, pass: 0, error: String(error), timestamp: new Date().toISOString() });
        this.reporters.emit(createEvent("file:error", { file: file.path, error: String(error) }));
        return null;
      }
    });

    this.reporters.emit(createEvent("pass:complete", { pass: 0 }));
    return { parsedFiles: parsed.filter((p): p is ParsedFile => p !== null), sources, errors };
  }

  /** knowledge.json doubles as the cache for incremental re-runs, so it is always written. */
  private async saveGraph(graph: KnowledgeGraph): Promise<void> {
    const target = path.join(this.config.outputDir, "knowledge.json");
    const tmp = `${target}.tmp`;
    await fsp.writeFile(tmp, JSON.stringify(graph, null, 2), "utf-8");
    await fsp.rename(tmp, target);
  }

  private initReporters(): void {
    for (const r of this.extraReporters) this.reporters.register(r);
    this.reporters.register(new LogReporter(this.config.outputDir));
    this.reporters.register(new JsonReporter(this.config.outputDir));
    this.runLogCollector = new RunLogCollector(this.config);
    this.reporters.register(this.runLogCollector);
  }

  private buildResult(startTime: string, manifest: FileManifest, errors: ExecutionResult["errors"], writtenFiles: string[], inlineDocs?: InlineDocsResult): EngineResult {
    const endTime = new Date().toISOString();
    const durationMs = new Date(endTime).getTime() - new Date(startTime).getTime();
    const documented = manifest.files.length - errors.length;

    return {
      status: errors.length > 0 ? "completed-with-errors" : "completed",
      startTime,
      endTime,
      duration: `${Math.round(durationMs / 1000)}s`,
      files: { total: manifest.files.length, documented, skipped: errors.length },
      errors,
      coverage: manifest.files.length > 0 ? Math.round((documented / manifest.files.length) * 100) : 0,
      passes: {},
      outputDir: this.config.outputDir,
      writtenFiles,
      inlineDocs,
    };
  }
}

/** Human name of the repo: from the git URL for clones (the cache folder has a hash suffix). */
function repoName(config: ResolvedConfig): string {
  const { remoteUrl, cloned } = config.repoMeta ?? {};
  if (cloned && remoteUrl) return remoteUrl.replace(/\.git$/, "").split(/[/:]/).filter(Boolean).pop() ?? path.basename(config.repoPath);
  return path.basename(config.repoPath);
}
