import { describe, it, expect, vi } from "vitest";
import { CircuitBreakerError } from "../src/llm/index.js";
import { withRetry } from "../src/llm/retry.js";
import type { RetryConfig } from "../src/llm/retry.js";

// Test the circuit breaker logic directly without going through the full provider
// This avoids the AWS SDK mock complexity and real network delays

describe("CircuitBreakerError", () => {
  it("has correct properties", () => {
    const error = new CircuitBreakerError(5, "503 Service Unavailable");
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(CircuitBreakerError);
    expect(error.name).toBe("CircuitBreakerError");
    expect(error.consecutiveFailures).toBe(5);
    expect(error.lastError).toBe("503 Service Unavailable");
    expect(error.message).toContain("5 consecutive failures");
  });
});

describe("Circuit Breaker Pattern (unit-level)", () => {
  // Simulate the circuit breaker logic as implemented in providers
  class MockProviderWithCircuitBreaker {
    private consecutiveFailures = 0;
    private maxConsecutiveFailures: number;
    private callFn: () => Promise<string>;

    constructor(maxFailures: number, callFn: () => Promise<string>) {
      this.maxConsecutiveFailures = maxFailures;
      this.callFn = callFn;
    }

    async infer(): Promise<string> {
      const fastRetryConfig: RetryConfig = { maxRetries: 1, baseDelayMs: 1, maxDelayMs: 2, jitterFactor: 0 };

      try {
        const result = await withRetry(this.callFn, fastRetryConfig);
        this.consecutiveFailures = 0;
        return result;
      } catch (error) {
        this.consecutiveFailures++;
        const errorMessage = error instanceof Error ? error.message : String(error);

        if (this.consecutiveFailures >= this.maxConsecutiveFailures) {
          throw new CircuitBreakerError(this.consecutiveFailures, errorMessage);
        }

        return ""; // Skip
      }
    }

    getConsecutiveFailures(): number {
      return this.consecutiveFailures;
    }
  }

  it("starts with 0 consecutive failures", () => {
    const provider = new MockProviderWithCircuitBreaker(5, async () => "ok");
    expect(provider.getConsecutiveFailures()).toBe(0);
  });

  it("returns result on success", async () => {
    const provider = new MockProviderWithCircuitBreaker(5, async () => "hello");
    const result = await provider.infer();
    expect(result).toBe("hello");
    expect(provider.getConsecutiveFailures()).toBe(0);
  });

  it("returns empty string on single failure (skip)", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("503 Service Unavailable"));
    const provider = new MockProviderWithCircuitBreaker(5, fn);

    const result = await provider.infer();
    expect(result).toBe("");
    expect(provider.getConsecutiveFailures()).toBe(1);
  });

  it("resets counter on success after failure", async () => {
    let shouldFail = true;
    const fn = vi.fn().mockImplementation(async () => {
      if (shouldFail) throw new Error("503 Service Unavailable");
      return "recovered";
    });

    const provider = new MockProviderWithCircuitBreaker(5, fn);

    // First call fails
    await provider.infer();
    expect(provider.getConsecutiveFailures()).toBe(1);

    // Next call succeeds
    shouldFail = false;
    const result = await provider.infer();
    expect(result).toBe("recovered");
    expect(provider.getConsecutiveFailures()).toBe(0);
  });

  it("throws CircuitBreakerError after threshold failures", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("503 Service Unavailable"));
    const provider = new MockProviderWithCircuitBreaker(3, fn);

    await provider.infer(); // fail 1
    await provider.infer(); // fail 2
    // fail 3 → circuit breaks
    await expect(provider.infer()).rejects.toThrow(CircuitBreakerError);
  });

  it("CircuitBreakerError has correct failure count", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("timeout"));
    const provider = new MockProviderWithCircuitBreaker(2, fn);

    await provider.infer(); // fail 1
    try {
      await provider.infer(); // fail 2 → throws
      expect.fail("Should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(CircuitBreakerError);
      expect((error as CircuitBreakerError).consecutiveFailures).toBe(2);
      expect((error as CircuitBreakerError).lastError).toBe("timeout");
    }
  });

  it("4 failures then success resets counter", async () => {
    let callCount = 0;
    const fn = vi.fn().mockImplementation(async () => {
      callCount++;
      if (callCount <= 4) throw new Error("fail"); // First 4 infer() calls' fn always fails
      return "ok";
    });

    const provider = new MockProviderWithCircuitBreaker(5, fn);

    await provider.infer(); // fail 1 (fn fails on call 1 and retry call 2)
    await provider.infer(); // fail 2 (fn fails on call 3 and retry call 4)
    expect(provider.getConsecutiveFailures()).toBe(2);

    // Next call: fn succeeds on call 5
    const result = await provider.infer();
    expect(result).toBe("ok");
    expect(provider.getConsecutiveFailures()).toBe(0);
  });
});
