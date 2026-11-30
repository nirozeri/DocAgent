// ─── Run Types ───────────────────────────────────────────────────────────────

export interface ErrorEntry {
  file: string;
  pass: number;
  error: string;
  timestamp: string;
}

// ─── Token Usage Types ───────────────────────────────────────────────────────

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  callCount: number;
  budgetTotal: number | null;
  budgetRemaining: number | null;
}
