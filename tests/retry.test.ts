import { describe, it, expect, vi } from "vitest";
import { withRetry, isTransientError, calculateDelay } from "../src/llm/retry.js";
import type { RetryConfig } from "../src/llm/retry.js";

describe("isTransientError", () => {
  it("classifies rate limit (429) as transient", () => {
    expect(isTransientError(new Error("429 Too Many Requests"))).toBe(true);
    expect(isTransientError(new Error("ThrottlingException: Rate exceeded"))).toBe(true);
  });

  it("classifies 5xx errors as transient", () => {
    expect(isTransientError(new Error("500 Internal Server Error"))).toBe(true);
    expect(isTransientError(new Error("503 Service Unavailable"))).toBe(true);
  });

  it("classifies timeout errors as transient", () => {
    expect(isTransientError(new Error("ETIMEDOUT"))).toBe(true);
    expect(isTransientError(new Error("Request timeout"))).toBe(true);
  });

  it("classifies network errors as transient", () => {
    expect(isTransientError(new Error("ECONNRESET"))).toBe(true);
    expect(isTransientError(new Error("ECONNREFUSED"))).toBe(true);
    expect(isTransientError(new Error("ENOTFOUND"))).toBe(true);
  });

  it("classifies auth errors (401/403) as permanent", () => {
    expect(isTransientError(new Error("401 Unauthorized"))).toBe(false);
    expect(isTransientError(new Error("403 Forbidden"))).toBe(false);
  });

  it("classifies bad request (400) as permanent", () => {
    expect(isTransientError(new Error("400 Bad Request"))).toBe(false);
    expect(isTransientError(new Error("Validation error: invalid model"))).toBe(false);
  });

  it("classifies not found (404) as permanent", () => {
    expect(isTransientError(new Error("404 Not Found"))).toBe(false);
  });

  it("treats unknown errors as transient", () => {
    expect(isTransientError(new Error("Something unexpected"))).toBe(true);
    expect(isTransientError("string error")).toBe(true);
  });
});

describe("calculateDelay", () => {
  it("produces increasing delays for successive attempts", () => {
    const config: RetryConfig = { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 10000, jitterFactor: 0 };
    const d0 = calculateDelay(0, config);
    const d1 = calculateDelay(1, config);
    const d2 = calculateDelay(2, config);
    expect(d0).toBe(1000);
    expect(d1).toBe(2000);
    expect(d2).toBe(4000);
  });

  it("caps at maxDelayMs", () => {
    const config: RetryConfig = { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 3000, jitterFactor: 0 };
    const d2 = calculateDelay(2, config); // 4000 would exceed max
    expect(d2).toBe(3000);
  });

  it("adds jitter within expected range", () => {
    const config: RetryConfig = { maxRetries: 3, baseDelayMs: 1000, maxDelayMs: 10000, jitterFactor: 0.1 };
    // Run multiple times to check jitter is bounded
    for (let i = 0; i < 20; i++) {
      const delay = calculateDelay(0, config);
      expect(delay).toBeGreaterThanOrEqual(1000);
      expect(delay).toBeLessThanOrEqual(1100); // 1000 + 1000*0.1
    }
  });
});

describe("withRetry", () => {
  const fastConfig: RetryConfig = { maxRetries: 3, baseDelayMs: 1, maxDelayMs: 10, jitterFactor: 0 };

  it("returns result on first success", async () => {
    const fn = vi.fn().mockResolvedValue("success");
    const result = await withRetry(fn, fastConfig);
    expect(result).toBe("success");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries on transient error and succeeds on 2nd attempt", async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error("503 Service Unavailable"))
      .mockResolvedValue("recovered");
    const result = await withRetry(fn, fastConfig);
    expect(result).toBe("recovered");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("retries up to maxRetries then throws", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("503 Service Unavailable"));
    await expect(withRetry(fn, fastConfig)).rejects.toThrow("503 Service Unavailable");
    expect(fn).toHaveBeenCalledTimes(4); // 1 initial + 3 retries
  });

  it("does not retry permanent errors", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("401 Unauthorized"));
    await expect(withRetry(fn, fastConfig)).rejects.toThrow("401 Unauthorized");
    expect(fn).toHaveBeenCalledTimes(1); // No retry
  });

  it("calls onRetry callback with correct context", async () => {
    const fn = vi.fn()
      .mockRejectedValueOnce(new Error("429 Rate limit"))
      .mockResolvedValue("ok");
    const onRetry = vi.fn();
    await withRetry(fn, fastConfig, onRetry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({
      attempt: 1,
      isTransient: true,
    }));
  });
});
