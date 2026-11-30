// ─── Reporter Types ──────────────────────────────────────────────────────────

import type { ErrorEntry, TokenUsage } from "./state-types.js";

export type EventType =
  | "run:start"
  | "run:complete"
  | "run:error"
  | "pass:start"
  | "pass:complete"
  | "file:start"
  | "file:complete"
  | "file:error"
  | "method:start"
  | "method:complete"
  | "item:done"
  | "run:paused"
  | "llm:call"
  | "llm:response"
  | "llm:retry"
  | "llm:failure"
  | "render:start"
  | "render:complete";

export interface ProgressEvent {
  type: EventType;
  timestamp: string;
  data: Record<string, unknown>;
}

export interface ExecutionResult {
  status: "completed" | "completed-with-errors" | "paused" | "failed";
  startTime: string;
  endTime: string;
  duration: string;
  files: { total: number; documented: number; skipped: number };
  errors: ErrorEntry[];
  coverage: number;
  passes: Record<string, "complete" | "skipped" | "failed">;
  tokenUsage?: TokenUsage;
}

export interface Reporter {
  name: string;
  onEvent(event: ProgressEvent): void;
  finalize(result: ExecutionResult): Promise<void>;
}
