import { describe, it, expect } from "vitest";
import { packageSpecProblem, renderCi } from "../src/auto/ci.js";
import { BaseProvider, TokenTracker, type ProviderRequest, type ProviderResponse } from "../src/llm/index.js";
import { VERSION } from "../src/version.js";

describe("where CI installs DocAgent from", () => {
  it("accepts reproducible locations", () => {
    for (const ok of [
      `https://github.com/acme/docagent/releases/download/v${VERSION}/docagent-${VERSION}.tgz`,
      `git+https://github.com/acme/docagent.git#v${VERSION}`,
      "github:acme/docagent#0123abcd",
      `docagent@${VERSION}`,
      "@acme/docagent@1.2.3",
      "./docagent-0.3.0.tgz",
    ]) expect(packageSpecProblem(ok), ok).toBeNull();
  });

  it("refuses floating ones", () => {
    expect(packageSpecProblem("git+https://github.com/acme/docagent.git")).toMatch(/Pin the git URL/);
    expect(packageSpecProblem("github:acme/docagent")).toMatch(/Pin the git URL/);
    expect(packageSpecProblem("docagent")).toMatch(/exact version/);
    expect(packageSpecProblem("docagent@latest")).toMatch(/exact version/);
    expect(packageSpecProblem("docagent@^1.0.0")).toMatch(/exact version/);
    expect(packageSpecProblem("a b")).toMatch(/spaces/);
  });

  it("tells people to use a release tarball when no location is given", () => {
    const yml = renderCi("github", { llm: { provider: "anthropic", model: "m" } });
    expect(yml).toContain(`releases/download/v${VERSION}/docagent-${VERSION}.tgz`);
    expect(yml).not.toMatch(/a git URL, tarball or private registry/);
  });
});

class FakeProvider extends BaseProvider {
  readonly name = "fake";
  inFlight = 0;
  maxInFlight = 0;
  sent = 0;
  constructor(budget: number, private readonly used: number) { super({ provider: "fake", model: "m", totalBudget: budget, maxTokens: 100 }, "m"); }
  async check(): Promise<void> {}
  protected async request(_req: ProviderRequest): Promise<ProviderResponse> {
    this.sent++;
    this.inFlight++;
    this.maxInFlight = Math.max(this.maxInFlight, this.inFlight);
    await new Promise((r) => setTimeout(r, 5));
    this.inFlight--;
    return { text: "ok", inputTokens: this.used - 50, outputTokens: 50 };
  }
}

describe("token budget", () => {
  it("reserves room before a call, so parallel calls can't overshoot", async () => {
    // Each call: prompt 400 chars (≈100 tokens) + maxTokens 100 = 200 reserved; it really uses 150.
    const p = new FakeProvider(1000, 150);
    const results = await Promise.all(Array.from({ length: 20 }, () => p.infer("x".repeat(400))));
    expect(p.sent).toBe(5); // 5 × 200 reserved = the whole budget, all at once
    expect(results.filter(Boolean)).toHaveLength(5);
    expect(p.getTokenUsage().totalTokens).toBeLessThanOrEqual(1000);
  });

  it("frees what a finished call didn't use", async () => {
    const p = new FakeProvider(1000, 150);
    for (let i = 0; i < 20; i++) await p.infer("x".repeat(400));
    // One at a time: 150 used per call, and the next one fits while 150×n + 200 ≤ 1000.
    expect(p.sent).toBe(6);
    expect(p.getTokenUsage().totalTokens).toBe(900);
  });

  it("has no limit without a budget", () => {
    const t = new TokenTracker(undefined);
    expect(t.reserve(1e12)).not.toBeNull();
  });
});
