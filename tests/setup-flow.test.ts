import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

/** The browser's plan → start logic (src/ui/setup-flow.js), run without a browser. */
type State = Record<string, unknown> & { summary: { planId?: number; superseded?: boolean } | null; summaryKey: string | null; error: string; busy: boolean };
interface Flow {
  choiceKey(s: State): string;
  needsPlan(s: State): boolean;
  createPlanFlow(deps: { state: State; call: (p: string, b: unknown) => Promise<any>; llm: () => unknown; onChange: () => void }): { prepare(): Promise<void>; start(): Promise<boolean> };
}

function loadFlow(): Flow {
  const ctx: Record<string, unknown> = {};
  ctx["globalThis"] = ctx;
  vm.runInNewContext(fs.readFileSync(path.resolve("src/ui/setup-flow.js"), "utf-8"), ctx);
  return ctx["DocAgentFlow"] as Flow;
}

const state = (over: Partial<State> = {}): State => ({
  source: "/repo", branch: "", ai: "none", model: {}, outputs: ["assistant"], comments: "off", outputRoot: "/out", keep: "manual",
  summary: null, summaryKey: null, error: "", busy: false, status: "", outcome: null, ...over,
});

/** A fake server: each /api/plan answers when the test says so. */
function fakeServer() {
  const calls: Array<{ path: string; body: any }> = [];
  const pending: Array<(v: unknown) => void> = [];
  let planId = 0;
  const call = (p: string, body: any) => {
    calls.push({ path: p, body });
    if (p === "/api/plan") {
      const id = ++planId;
      return new Promise((resolve) => pending.push(() => resolve({ planId: id, outputRoot: body.outputRoot })));
    }
    return Promise.resolve({ ok: true });
  };
  return { calls, call, answer: (i: number) => pending[i]!(undefined) };
}

const tick = () => new Promise((r) => setTimeout(r, 0));

describe("setup flow", () => {
  const F = loadFlow();

  it("asks for a new plan only when the choices changed", () => {
    const s = state();
    expect(F.needsPlan(s)).toBe(true);
    s.summaryKey = F.choiceKey(s);
    expect(F.needsPlan(s)).toBe(false);
    s.outputRoot = "/elsewhere";
    expect(F.needsPlan(s)).toBe(true);
  });

  it("keeps only the newest plan when an older one answers last", async () => {
    const srv = fakeServer();
    const s = state();
    const flow = F.createPlanFlow({ state: s, call: srv.call, llm: () => ({ provider: "none" }), onChange: () => {} });
    const first = flow.prepare();
    s.outputRoot = "/new-out";
    const second = flow.prepare();
    srv.answer(1); await second;
    srv.answer(0); await first; // the old plan comes back last
    expect(s.summary).toMatchObject({ planId: 2, outputRoot: "/new-out" });
  });

  it("re-plans when the folder changed after the estimate, then starts that plan", async () => {
    const srv = fakeServer();
    const s = state();
    const flow = F.createPlanFlow({ state: s, call: srv.call, llm: () => ({ provider: "none" }), onChange: () => {} });
    const p = flow.prepare(); srv.answer(0); await p;
    s.outputRoot = "/chosen";
    const started = flow.start();
    await tick(); await tick();
    srv.answer(1);
    expect(await started).toBe(true);
    const paths = srv.calls.map((c) => c.path);
    expect(paths).toEqual(["/api/plan", "/api/reset", "/api/plan", "/api/start"]);
    expect(srv.calls[2]!.body.outputRoot).toBe("/chosen");
    expect(srv.calls[3]!.body).toEqual({ planId: 2 });
  });

  it("ignores a plan the server reports as replaced", async () => {
    const s = state();
    const flow = F.createPlanFlow({ state: s, call: async () => ({ superseded: true }), llm: () => null, onChange: () => {} });
    await flow.prepare();
    expect(s.summary).toBeNull();
  });

  it("shows the server's error and doesn't claim the run started", async () => {
    const s = state();
    const call = async (p: string) => { if (p === "/api/start") throw new Error("The plan changed"); return { planId: 1 }; };
    const flow = F.createPlanFlow({ state: s, call, llm: () => null, onChange: () => {} });
    await flow.prepare();
    expect(await flow.start()).toBe(false);
    expect(s.error).toBe("The plan changed");
    expect(s.busy).toBe(false);
  });
});
