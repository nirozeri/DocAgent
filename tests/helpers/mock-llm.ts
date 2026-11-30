import type { InferOptions, LLMProvider } from "../../src/llm/index.js";
import type { TokenUsage } from "../../src/models/index.js";

export interface MockLLMOptions {
  responses?: Map<string, string>;
  failAfter?: number;
}

export class MockLLMProvider implements LLMProvider {
  readonly name = "mock";
  readonly model = "mock-model";
  private responses: Map<string, string>;
  private failAfter: number;
  private callCount = 0;
  private callLog: Array<{ prompt: string; response: string; timestamp: string }> = [];
  private totalInputTokens = 0;
  private totalOutputTokens = 0;

  constructor(options?: MockLLMOptions) {
    this.responses = options?.responses ?? new Map();
    this.failAfter = options?.failAfter ?? Infinity;
  }

  async check(): Promise<void> {}

  async infer(prompt: string, _options?: InferOptions): Promise<string> {
    this.callCount++;

    if (this.callCount > this.failAfter) {
      throw new Error("MockLLMProvider: configured to fail after " + this.failAfter + " calls");
    }

    // Try to match a response based on file path in the prompt
    let response = "";
    for (const [key, value] of this.responses) {
      if (prompt.includes(key)) {
        response = value;
        break;
      }
    }

    // Default: a valid tagged response echoing what is being documented
    if (!response) {
      const subject = prompt.match(/^(?:Signature|Name|File|Module|Project): (.+)$/m)?.[1] ?? "item";
      response = `SUMMARY: Mock summary of ${subject}.\nDETAILS: Mock details.\nRESPONSIBILITY: Mock responsibility.`;
    }

    // Simulate token usage
    this.totalInputTokens += 50;
    this.totalOutputTokens += 30;

    this.callLog.push({ prompt, response, timestamp: new Date().toISOString() });
    return response;
  }

  getTokenUsage(): TokenUsage {
    return {
      inputTokens: this.totalInputTokens,
      outputTokens: this.totalOutputTokens,
      totalTokens: this.totalInputTokens + this.totalOutputTokens,
      callCount: this.callCount,
      budgetTotal: null,
      budgetRemaining: null,
    };
  }

  getCallLog(): Array<{ prompt: string; response: string; timestamp: string }> {
    return this.callLog;
  }

  getCallCount(): number {
    return this.callCount;
  }
}
