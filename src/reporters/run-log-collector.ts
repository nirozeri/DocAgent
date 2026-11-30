import type { ExecutionResult, ProgressEvent, Reporter, ResolvedConfig } from "../models/index.js";

export interface LogEntry {
  timestamp: string;
  phase: "initialization" | "steps" | "conclusion";
  type: "info" | "step-start" | "step-complete" | "file" | "method" | "error" | "warning" | "summary";
  message: string;
  details?: Record<string, unknown>;
  indent?: number;
}

export interface RunLog {
  startTime: string;
  endTime?: string;
  initialization: {
    repoPath: string;
    outputDir: string;
    formats: string[];
    totalFiles: number;
    filesByLanguage: Record<string, number>;
    config: Record<string, unknown>;
  };
  steps: StepLog[];
  conclusion?: {
    status: string;
    filesDocumented: number;
    totalFiles: number;
    coverage: number;
    duration: string;
    tokenUsage?: { total: number; calls: number; budgetRemaining: number | null };
    errors: number;
    outputDir: string;
  };
  entries: LogEntry[];
}

export interface StepLog {
  number: number;
  name: string;
  startTime: string;
  endTime?: string;
  files: Array<{ path: string; methods: Array<{ name: string; duration: number; tokens: number }>; duration: number }>;
  status: "running" | "complete" | "failed";
  summary?: Record<string, unknown>;
}

export class RunLogCollector implements Reporter {
  name = "run-log";
  private log: RunLog;
  private currentStep: StepLog | null = null;
  private activeFiles = new Map<string, { path: string; methods: Array<{ name: string; duration: number; tokens: number }>; startTime: number }>();
  private config: ResolvedConfig;

  constructor(config: ResolvedConfig) {
    this.config = config;
    this.log = {
      startTime: new Date().toISOString(),
      initialization: {
        repoPath: config.repoPath,
        outputDir: config.outputDir,
        formats: config.formats,
        totalFiles: 0,
        filesByLanguage: {},
        config: {
          concurrency: config.concurrency,
          inlineDocs: config.inlineDocs,
          llm: config.llm ? { provider: config.llm.provider, model: config.llm.model, maxTokens: config.llm.maxTokens ?? 500 } : null,
        },
      },
      steps: [],
      entries: [],
    };
  }

  onEvent(event: ProgressEvent): void {
    switch (event.type) {
      case "run:start":
        this.log.initialization.totalFiles = (event.data["totalFiles"] as number) ?? 0;
        this.addEntry("initialization", "info", `Discovered ${this.log.initialization.totalFiles} source files`);
        break;

      case "pass:start": {
        const pass = (event.data["pass"] as number) ?? 0;
        const name = (event.data["name"] as string) ?? `Step ${pass}`;
        this.currentStep = { number: pass, name, startTime: new Date().toISOString(), files: [], status: "running" };
        this.log.steps.push(this.currentStep);
        this.addEntry("steps", "step-start", `Step ${pass}/6 · ${name}`);
        break;
      }

      case "pass:complete": {
        if (this.currentStep) {
          this.currentStep.endTime = new Date().toISOString();
          this.currentStep.status = "complete";
          if (event.data["summary"]) {
            this.currentStep.summary = event.data["summary"] as Record<string, unknown>;
          }
          this.addEntry("steps", "step-complete", `Step ${this.currentStep.number} complete`, { duration: event.data["duration"], summary: event.data["summary"] });
        }
        break;
      }

      case "file:start": {
        const file = (event.data["file"] as string) ?? "";
        this.activeFiles.set(file, { path: file, methods: [], startTime: Date.now() });
        this.addEntry("steps", "file", file, { step: this.currentStep?.number }, 1);
        break;
      }

      case "file:complete": {
        const completedFile = (event.data["file"] as string) ?? "";
        const fileData = this.activeFiles.get(completedFile);
        if (fileData && this.currentStep) {
          const duration = Date.now() - fileData.startTime;
          this.currentStep.files.push({ path: fileData.path, methods: fileData.methods, duration });
        }
        this.activeFiles.delete(completedFile);
        break;
      }

      case "file:error": {
        const errorFile = (event.data["file"] as string) ?? "";
        const error = (event.data["error"] as string) ?? "";
        this.addEntry("steps", "error", `${errorFile}: ${error}`, undefined, 1);
        break;
      }

      case "method:complete": {
        const method = (event.data["method"] as string) ?? "";
        const duration = (event.data["duration"] as number) ?? 0;
        const tokens = (event.data["tokens"] as number) ?? 0;
        const methodFile = (event.data["file"] as string) ?? "";
        const fileData = this.activeFiles.get(methodFile);
        if (fileData) {
          fileData.methods.push({ name: method, duration, tokens });
        }
        this.addEntry("steps", "method", `${method} (${duration}ms, ${tokens} tokens)`, undefined, 2);
        break;
      }

      case "llm:retry": {
        const attempt = (event.data["attempt"] as number) ?? 0;
        const error = (event.data["error"] as string) ?? "";
        this.addEntry("steps", "warning", `Retry attempt ${attempt}: ${error}`, undefined, 2);
        break;
      }

      case "llm:failure": {
        const error = (event.data["error"] as string) ?? "";
        const failures = (event.data["consecutiveFailures"] as number) ?? 0;
        this.addEntry("steps", "error", `LLM failure (${failures} consecutive): ${error}`, undefined, 2);
        break;
      }

      case "render:start":
        this.addEntry("steps", "step-start", "Rendering output files");
        break;

      case "render:complete":
        this.addEntry("steps", "step-complete", "Rendering complete");
        break;

      case "run:complete": {
        const result = event.data["result"] as ExecutionResult | undefined;
        if (result) {
          this.log.conclusion = {
            status: result.status,
            filesDocumented: result.files.documented,
            totalFiles: result.files.total,
            coverage: result.coverage,
            duration: result.duration,
            tokenUsage: result.tokenUsage ? { total: result.tokenUsage.totalTokens, calls: result.tokenUsage.callCount, budgetRemaining: result.tokenUsage.budgetRemaining } : undefined,
            errors: result.errors.length,
            outputDir: this.config.outputDir,
          };
          this.addEntry("conclusion", "summary", `Documentation generated: ${result.files.documented}/${result.files.total} files (${result.coverage}%)`);
        }
        this.log.endTime = new Date().toISOString();
        break;
      }

      case "run:error": {
        const error = (event.data["error"] as string) ?? "";
        this.addEntry("conclusion", "error", error);
        this.log.endTime = new Date().toISOString();
        break;
      }
    }
  }

  async finalize(_result: ExecutionResult): Promise<void> {
    // Nothing to finalize — log is collected in memory
  }

  getLog(): RunLog {
    return this.log;
  }

  private addEntry(phase: LogEntry["phase"], type: LogEntry["type"], message: string, details?: Record<string, unknown>, indent?: number): void {
    this.log.entries.push({ timestamp: new Date().toISOString(), phase, type, message, details, indent });
  }
}
