/*
 * The setup flow's plan → start transitions, kept out of page.html so they can be
 * tested on their own (tests/setup-flow.test.ts). No DOM access here: the page
 * passes in its state object, the server call, and what to do after a change.
 *
 * The server inlines this file into page.html when it serves the page, so the UI
 * is still a single response under the same Content-Security-Policy.
 */
"use strict";
globalThis.DocAgentFlow = (() => {
  /** What a prepared run was made with. When it changes, the run must be prepared again. */
  function choiceKey(s) {
    return JSON.stringify([s.source.trim(), s.branch.trim(), s.ai, s.model[s.ai] || "", [...s.outputs].sort(), s.comments, s.outputRoot.trim()]);
  }

  /** The Ready screen has no estimate for the current choices yet (and isn't showing an error). */
  function needsPlan(s) {
    return !s.summary && !s.error && s.summaryKey !== choiceKey(s);
  }

  /** The /api/plan request for the current choices. */
  function planRequest(s, llm) {
    return {
      source: s.source.trim(),
      branch: s.branch.trim() || undefined,
      llm,
      outputs: s.outputs,
      comments: s.comments,
      outputRoot: s.outputRoot.trim() || undefined,
      keep: s.keep,
      ci: [],
    };
  }

  /**
   * prepare(): read the code and estimate the run for the current choices. Only the
   * answer for the newest choices is kept (the user may change them while it runs).
   * start(): start exactly the prepared plan the screen shows, preparing it again
   * first if the choices changed. Resolves true once the run has started.
   */
  function createPlanFlow({ state: s, call, llm, onChange }) {
    async function prepare() {
      const key = choiceKey(s);
      s.summaryKey = key; s.summary = null; s.error = ""; s.status = "Reading the code…";
      try {
        const summary = await call("/api/plan", planRequest(s, llm()));
        if (s.summaryKey !== key || summary.superseded) return;
        s.summary = summary;
      } catch (e) {
        if (s.summaryKey === key) s.error = e.message;
      }
      onChange();
    }

    async function start() {
      s.busy = true; s.error = ""; onChange();
      try {
        if (s.summaryKey !== choiceKey(s) || !s.summary) {
          await call("/api/reset", {}).catch(() => {});
          await prepare();
          if (!s.summary) { s.busy = false; onChange(); return false; }
        }
        // A quick run can finish before this answer arrives — then the events have already moved on.
        await call("/api/start", { planId: s.summary.planId });
        s.outcome = null; s.busy = false; s.summary = null; s.summaryKey = null;
        return true;
      } catch (err) {
        s.busy = false; s.error = err.message; onChange();
        return false;
      }
    }

    return { prepare, start };
  }

  return { choiceKey, needsPlan, planRequest, createPlanFlow };
})();
