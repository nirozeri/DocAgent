// ─── Retry with Exponential Backoff ──────────────────────────────────────────

export interface RetryConfig {
  maxRetries: number;
  baseDelayMs: number;
  maxDelayMs: number;
  jitterFactor: number;
}

export interface RetryContext {
  attempt: number;
  error: Error;
  delayMs: number;
  isTransient: boolean;
}

export const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelayMs: 1000,
  maxDelayMs: 10000,
  jitterFactor: 0.1,
};

/**
 * Classify whether an error is transient (retryable) or permanent.
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof Error) {
    const message = error.message.toLowerCase();
    const name = error.name.toLowerCase();

    // HTTP status-based classification
    if (message.includes("429") || message.includes("rate") || message.includes("throttl")) return true;
    if (/5\d{2}/.test(message) || message.includes("internal server error") || message.includes("service unavailable")) return true;

    // Network errors
    if (name.includes("timeout") || message.includes("timeout") || message.includes("etimedout") || message.includes("esockettimedout")) return true;
    if (message.includes("econnreset") || message.includes("econnrefused") || message.includes("enotfound") || message.includes("enetunreach")) return true;

    // Permanent errors — NOT retryable
    if (message.includes("401") || message.includes("403") || message.includes("unauthorized") || message.includes("forbidden")) return false;
    if (message.includes("400") || message.includes("bad request") || message.includes("validation")) return false;
    if (message.includes("404") || message.includes("not found")) return false;
  }

  // Unknown errors: treat as transient (be optimistic)
  return true;
}

/**
 * Calculate delay for a given retry attempt using exponential backoff with jitter.
 */
export function calculateDelay(attempt: number, config: RetryConfig): number {
  const exponentialDelay = Math.min(config.baseDelayMs * Math.pow(2, attempt), config.maxDelayMs);
  const jitter = Math.random() * exponentialDelay * config.jitterFactor;
  return exponentialDelay + jitter;
}

/**
 * Execute an async function with retry logic.
 * Only retries on transient errors; permanent errors throw immediately.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  config: RetryConfig = DEFAULT_RETRY_CONFIG,
  onRetry?: (context: RetryContext) => void,
): Promise<T> {
  let lastError: Error | undefined;

  for (let attempt = 0; attempt <= config.maxRetries; attempt++) {
    try {
      return await fn();
    } catch (error) {
      lastError = error instanceof Error ? error : new Error(String(error));

      // If permanent error, throw immediately — no retry
      if (!isTransientError(error)) {
        throw lastError;
      }

      // If we've exhausted all retries, throw
      if (attempt >= config.maxRetries) {
        throw lastError;
      }

      // Calculate delay and wait
      const delayMs = calculateDelay(attempt, config);

      if (onRetry) {
        onRetry({
          attempt: attempt + 1,
          error: lastError,
          delayMs,
          isTransient: true,
        });
      }

      await sleep(delayMs);
    }
  }

  // Should never reach here, but satisfy TypeScript
  throw lastError ?? new Error("Retry failed");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
