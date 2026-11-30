import type { ExecutionResult, ProgressEvent, Reporter } from "../models/index.js";

/**
 * Turns the engine's event stream into one plain-language snapshot of the run.
 * The terminal and the browser UI both render this same state, so they always agree.
 */

export type StepId = "read" | "functions" | "classes" | "files" | "folders" | "overview" | "save";

export interface StepState {
  id: StepId;
  label: string;
  status: "waiting" | "active" | "done";
  done: number;
  total: number;
}

export interface ProgressState {
  status: "running" | "done" | "paused" | "failed";
  steps: StepState[];
  /** What the AI is working on right now, e.g. "src/llm/index.ts › check". */
  current?: string;
  /** AI answers received vs. the most the run will need. */
  answers: { done: number; total: number };
  etaSeconds?: number;
  elapsedSeconds: number;
  /** Items the AI couldn't answer (they keep a simpler description). */
  skipped: number;
  /** Short, temporary message such as "The AI is busy — trying again…". */
  notice?: string;
  error?: string;
}

export const STEP_LABELS: Record<StepId, string> = {
  read: "Reading your code",
  functions: "Explaining each function",
  classes: "Explaining each class",
  files: "Summarizing each file",
  folders: "Summarizing each folder",
  overview: "Writing the big-picture overview",
  save: "Saving your docs",
};

/** Without an AI nothing is "explained" — the code is only mapped. */
const NO_AI_LABELS: Partial<Record<StepId, string>> = {
  functions: "Mapping each function",
  classes: "Mapping each class",
  files: "Mapping each file",
  folders: "Mapping each folder",
  overview: "Putting together the overview",
};

const PASS_TO_STEP: StepId[] = ["read", "functions", "classes", "files", "folders", "overview"];

/** Fewer answers than this and the time estimate is too noisy to show. */
const MIN_ANSWERS_FOR_ETA = 3;

export class ProgressTracker implements Reporter {
  name = "progress";
  private state: ProgressState;
  private listeners = new Set<(s: ProgressState) => void>();
  private startedAt = Date.now();
  private firstCallAt: number | null = null;
  private lastAnswerAt: number | null = null;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(opts: { aiRequests?: number; startedAt?: number } = {}) {
    this.startedAt = opts.startedAt ?? Date.now();
    this.state = {
      status: "running",
      steps: (Object.keys(STEP_LABELS) as StepId[]).map((id) => ({ id, label: STEP_LABELS[id], status: "waiting", done: 0, total: 0 })),
      answers: { done: 0, total: opts.aiRequests ?? 0 },
      elapsedSeconds: 0,
      skipped: 0,
    };
  }

  /** Called on every change; returns an unsubscribe function. */
  subscribe(fn: (s: ProgressState) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Average time between AI answers so far (includes parallelism), for future estimates. */
  secondsPerAnswer(): number | undefined {
    const { done } = this.state.answers;
    if (!this.firstCallAt || !this.lastAnswerAt || done === 0) return undefined;
    return (this.lastAnswerAt - this.firstCallAt) / 1000 / done;
  }

  snapshot(): ProgressState {
    this.state.elapsedSeconds = Math.round((Date.now() - this.startedAt) / 1000);
    this.state.etaSeconds = this.computeEta();
    return structuredClone(this.state);
  }

  onEvent(event: ProgressEvent): void {
    const d = event.data;
    switch (event.type) {
      case "run:start": {
        if (typeof d["aiRequests"] === "number") this.state.answers.total = d["aiRequests"];
        const counts = (d["counts"] ?? {}) as Partial<Record<StepId, number>>;
        for (const step of this.state.steps) {
          if (counts[step.id] !== undefined) step.total = counts[step.id]!;
          if (d["usesAi"] === false && NO_AI_LABELS[step.id]) step.label = NO_AI_LABELS[step.id]!;
        }
        // The code was already read while preparing the plan.
        const read = this.step("read")!;
        read.status = "done";
        read.done = read.total;
        break;
      }
      case "pass:start": {
        const step = this.step(PASS_TO_STEP[d["pass"] as number]);
        if (!step) return;
        this.finishActive(step.id);
        step.status = "active";
        step.total = (d["total"] as number) ?? 0;
        step.done = 0;
        break;
      }
      case "file:complete":
      case "file:error": {
        const read = this.step("read")!;
        if (read.status === "active") read.done++;
        break;
      }
      case "item:done": {
        const step = this.step(PASS_TO_STEP[d["pass"] as number]);
        if (step) step.done = Math.min(step.total || Infinity, step.done + 1);
        break;
      }
      case "pass:complete": {
        const step = this.step(PASS_TO_STEP[d["pass"] as number]);
        if (step) { step.status = "done"; step.done = step.total; }
        break;
      }
      case "llm:call":
        this.firstCallAt ??= Date.now();
        this.state.current = describeItem(d);
        break;
      case "llm:response":
        this.state.answers.done++;
        this.lastAnswerAt = Date.now();
        if (this.state.answers.done > this.state.answers.total) this.state.answers.total = this.state.answers.done;
        break;
      case "llm:retry":
        this.flash("The AI is busy — trying again…");
        break;
      case "llm:failure":
        this.state.skipped++;
        this.flash("The AI didn't answer one item — it keeps a simpler description.");
        break;
      case "render:start":
        this.finishActive("save");
        this.step("save")!.status = "active";
        this.state.current = undefined;
        break;
      case "render:complete":
        this.step("save")!.status = "done";
        break;
      case "run:complete":
        this.finishActive();
        this.state.status = "done";
        this.state.current = undefined;
        break;
      case "run:paused":
        this.state.status = "paused";
        this.state.current = undefined;
        break;
      case "run:error":
        this.state.status = "failed";
        this.state.error = String(d["error"] ?? "Something went wrong.");
        this.state.current = undefined;
        break;
      default:
        return;
    }
    this.emit();
  }

  async finalize(_result: ExecutionResult): Promise<void> {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
  }

  private step(id: StepId | undefined): StepState | undefined {
    return id ? this.state.steps.find((s) => s.id === id) : undefined;
  }

  /** Steps finish in order, so starting one means every earlier step is done. */
  private finishActive(until?: StepId): void {
    for (const s of this.state.steps) {
      if (s.id === until) break;
      if (s.status !== "done") { s.status = "done"; s.done = s.total; }
    }
  }

  private flash(message: string): void {
    this.state.notice = message;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => { this.state.notice = undefined; this.emit(); }, 8000);
    this.noticeTimer.unref?.();
  }

  private computeEta(): number | undefined {
    const { done, total } = this.state.answers;
    if (this.state.status !== "running" || !this.firstCallAt || done < MIN_ANSWERS_FOR_ETA || total <= done) return undefined;
    const perAnswer = (Date.now() - this.firstCallAt) / done;
    return Math.round(((total - done) * perAnswer) / 1000);
  }

  private emit(): void {
    const snap = this.snapshot();
    for (const fn of this.listeners) {
      try { fn(snap); } catch { /* a broken listener never stops the run */ }
    }
  }
}

function describeItem(d: Record<string, unknown>): string {
  const file = String(d["file"] ?? "");
  const name = String(d["method"] ?? "");
  const level = String(d["level"] ?? "");
  if (level === "solution") return "the whole project";
  if (level === "module" || level === "file" || !name) return file;
  return `${file} › ${name}`;
}

/** "about 12 minutes", "under a minute", "about 1 hour 10 minutes". */
export function humanDuration(seconds: number): string {
  if (seconds < 50) return "under a minute";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `about ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const h = Math.floor(minutes / 60);
  const m = Math.round((minutes % 60) / 5) * 5;
  return `about ${h} hour${h === 1 ? "" : "s"}${m ? ` ${m} minutes` : ""}`;
}

/** Exact elapsed time: "45s", "12m 5s", "1h 3m". */
export function clockDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m ${seconds % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}
