import chalk from "chalk";
import type { Area, Assessment, Severity } from "../app/assess.js";
import type { FixPlan } from "../app/plan.js";

const AREA_TITLE: Record<Area, string> = { code: "Comments in the code", project: "Project docs", ai: "Docs for AI assistants", freshness: "Kept up to date" };
const MARK: Record<Severity, string> = { critical: chalk.red("✕"), serious: chalk.yellow("▲"), warning: chalk.yellow("•"), good: chalk.green("✓") };

function bar(score: number): string {
  const n = Math.round(score / 10);
  const paint = score >= 75 ? chalk.green : score >= 45 ? chalk.yellow : chalk.red;
  return paint("█".repeat(n)) + chalk.dim("░".repeat(10 - n));
}

/** The review as plain terminal text: scores, what needs work, and the plan. */
export function printAssessment(a: Assessment, opts: { plan?: boolean } = {}): void {
  const grade = { good: chalk.green("Good"), fair: chalk.yellow("Fair"), poor: chalk.red("Needs work") }[a.grade];
  console.log("");
  console.log(`  ${chalk.bold("How the docs look today")}   ${chalk.bold(String(a.score))}${chalk.dim("/100")}  ${grade}`);
  const n = (v: number, one: string, many: string) => `${v.toLocaleString()} ${v === 1 ? one : many}`;
  console.log(chalk.dim(`  ${n(a.code.files, "file", "files")} · ${n(a.code.symbols, "function or class", "functions and classes")} (tests not counted)`));
  console.log("");
  for (const area of ["code", "project", "ai", "freshness"] as Area[]) {
    const s = a.areas[area];
    console.log(`  ${bar(s.score)} ${AREA_TITLE[area].padEnd(23)} ${String(s.score).padStart(3)}  ${chalk.dim(s.summary)}`);
  }
  const issues = a.findings.filter((f) => f.severity !== "good");
  if (issues.length) {
    console.log(chalk.bold("\n  What needs work"));
    for (const f of issues) {
      console.log(`  ${MARK[f.severity]} ${f.title}`);
      console.log(chalk.dim(`    ${f.detail}`));
    }
  }
  const good = a.findings.filter((f) => f.severity === "good");
  if (good.length) {
    console.log(chalk.bold("\n  Already good"));
    for (const f of good) console.log(`  ${MARK.good} ${f.title}`);
  }
  if (opts.plan === false) return;
  console.log(chalk.bold("\n  Plan"));
  a.plan.forEach((step, i) => {
    const who = step.who === "docagent" ? chalk.black.bgGreenBright(" DocAgent ") : chalk.black.bgWhite("   You    ");
    console.log(`  ${i + 1}. ${who} ${step.title}`);
    console.log(chalk.dim(`     ${step.detail}`));
  });
  console.log(chalk.dim(`\n  A first full run takes up to ${a.aiRequests.toLocaleString()} AI requests; later runs only redo what changed.`));
}

/** The plan to fix the docs, grouped by priority. */
export function printFixPlan(p: FixPlan): void {
  console.log("");
  console.log(`  ${chalk.bold("A plan to fix the docs")}  ${chalk.dim(p.source === "ai" ? `written by ${p.plannedBy}` : "DocAgent's standard plan")}`);
  if (p.note) console.log(chalk.yellow(`  ${p.note}`));
  console.log(`  ${p.summary}`);
  let n = 0;
  for (const [id, label] of [["now", "Now"], ["next", "Next"], ["later", "Later"]] as const) {
    const steps = p.steps.filter((s) => s.priority === id);
    if (!steps.length) continue;
    console.log(chalk.bold(`\n  ${label}`));
    for (const s of steps) {
      n++;
      const who = s.who === "docagent" ? chalk.black.bgGreenBright(" DocAgent ") : chalk.black.bgWhite("   You    ");
      console.log(`  ${n}. ${who} ${s.title}${s.effort ? chalk.dim(` · ${s.effort}`) : ""}`);
      if (s.why) console.log(chalk.dim(`     ${s.why}`));
      for (const act of s.actions) console.log(chalk.dim(`       – ${act}`));
    }
  }
}
