import { describe, it, expect, vi } from "vitest";
import { ReporterRegistry, createEvent } from "../src/reporters/index.js";
import type { ExecutionResult, Reporter } from "../src/models/index.js";

describe("ReporterRegistry", () => {
  it("emits events to all registered reporters", () => {
    const registry = new ReporterRegistry();
    const onEvent = vi.fn();
    const reporter: Reporter = { name: "test", onEvent, finalize: vi.fn() };
    registry.register(reporter);

    const event = createEvent("file:start", { file: "a.ts" });
    registry.emit(event);

    expect(onEvent).toHaveBeenCalledWith(event);
  });

  it("does not crash if a reporter throws", () => {
    const registry = new ReporterRegistry();
    const badReporter: Reporter = {
      name: "bad",
      onEvent: () => { throw new Error("boom"); },
      finalize: vi.fn(),
    };
    const goodReporter: Reporter = { name: "good", onEvent: vi.fn(), finalize: vi.fn() };
    registry.register(badReporter);
    registry.register(goodReporter);

    const event = createEvent("file:start", { file: "a.ts" });
    registry.emit(event);

    expect(goodReporter.onEvent).toHaveBeenCalledWith(event);
  });

  it("finalizes all reporters", async () => {
    const registry = new ReporterRegistry();
    const finalize = vi.fn();
    registry.register({ name: "r1", onEvent: vi.fn(), finalize });
    registry.register({ name: "r2", onEvent: vi.fn(), finalize });

    const result = { status: "completed" } as ExecutionResult;
    await registry.finalize(result);

    expect(finalize).toHaveBeenCalledTimes(2);
  });
});

describe("createEvent", () => {
  it("creates event with timestamp", () => {
    const event = createEvent("pass:start", { pass: 1 });
    expect(event.type).toBe("pass:start");
    expect(event.data["pass"]).toBe(1);
    expect(event.timestamp).toBeDefined();
  });
});
