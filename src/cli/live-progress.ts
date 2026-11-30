import chalk from "chalk";
import { humanDuration, type ProgressState, type ProgressTracker, type StepState } from "../app/progress.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const BAR_WIDTH = 24;

const UNITS: Record<StepState["id"], [string, string] | null> = {
  read: ["file", "files"], functions: ["function", "functions"], classes: ["class", "classes"], files: ["file", "files"], folders: ["folder", "folders"], overview: null, save: null,
};

/**
 * Shows the run as a checklist that updates in place:
 *
 *   ✓ Reading your code                  49 files
 *   ⠹ Summarizing each file              12 of 49  ━━━━━━──────────────────
 *       src/llm/index.ts
 *   ○ Summarizing each folder
 *
 *   210 of 397 AI answers · about 6 minutes left · Ctrl+C to pause
 *
 * Without a terminal (CI, piped output) it prints one line per step instead.
 */
export class LiveProgress {
  private frame = 0;
  private drawnLines = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private state: ProgressState;
  private unsubscribe: () => void;
  private printedSteps = new Set<string>();
  private lastPlainPercent = -1;
  private lastPlainNotice: string | undefined;
  private pausing = false;
  private readonly live: boolean;

  constructor(tracker: ProgressTracker, opts: { plain?: boolean } = {}) {
    this.live = !opts.plain && process.stdout.isTTY === true;
    this.state = tracker.snapshot();
    this.unsubscribe = tracker.subscribe((s) => {
      this.state = s;
      if (!this.live) this.printPlain();
    });
    if (this.live) {
      process.stdout.write("\x1b[?25l"); // hide cursor
      this.timer = setInterval(() => { this.state = tracker.snapshot(); this.draw(); }, 120);
      this.draw();
    }
  }

  /** Show that Ctrl+C was received while the current answers finish. */
  markPausing(): void {
    this.pausing = true;
    if (this.live) this.draw();
    else console.log("Pausing — saving your progress…");
  }

  stop(): void {
    this.unsubscribe();
    if (this.timer) clearInterval(this.timer);
    if (this.live) {
      this.draw(true);
      process.stdout.write("\x1b[?25h");
    }
  }

  // ─── Live (TTY) ────────────────────────────────────────────────────────────

  private draw(final = false): void {
    this.frame = (this.frame + 1) % SPINNER.length;
    const width = Math.max(40, (process.stdout.columns || 80) - 2);
    const lines: string[] = [];
    for (const step of this.state.steps) {
      if (step.id === "classes" && step.total === 0) continue;
      lines.push(fit(this.stepLine(step), width));
      if (step.status === "active" && this.state.current && !final) {
        lines.push(fit(chalk.dim(`      ${this.state.current}`), width));
      }
    }
    const footer = this.footer(final);
    if (footer) lines.push("", fit(footer, width));
    if (this.state.notice && !final) lines.push(fit(chalk.yellow(`  ${this.state.notice}`), width));

    let out = this.drawnLines ? `\x1b[${this.drawnLines}A` : "";
    for (const l of lines) out += `\x1b[2K${l}\n`;
    // Clear leftovers when the block got shorter.
    for (let i = lines.length; i < this.drawnLines; i++) out += "\x1b[2K\n";
    const extra = Math.max(0, this.drawnLines - lines.length);
    if (extra) out += `\x1b[${extra}A`;
    process.stdout.write(out);
    this.drawnLines = lines.length;
  }

  private stepLine(step: StepState): string {
    const label = step.label.padEnd(34);
    if (step.status === "done") {
      const what = step.total && UNITS[step.id] ? chalk.dim(`${step.total.toLocaleString()} ${UNITS[step.id]![step.total === 1 ? 0 : 1]}`) : "";
      return `  ${chalk.green("✓")} ${label}${what}`;
    }
    if (step.status === "waiting") return chalk.dim(`  ○ ${step.label}`);
    const icon = this.pausing ? chalk.yellow("‖") : chalk.cyan(SPINNER[this.frame]);
    if (!step.total || step.total === 1) return `  ${icon} ${chalk.bold(label)}`;
    const counts = `${step.done.toLocaleString()} of ${step.total.toLocaleString()}`.padEnd(14);
    return `  ${icon} ${chalk.bold(label)}${counts}${bar(step.done / step.total)}`;
  }

  private footer(final: boolean): string {
    const { answers, etaSeconds } = this.state;
    const parts: string[] = [];
    if (answers.total > 0) parts.push(`${answers.done.toLocaleString()} of ${answers.total.toLocaleString()} AI answers`);
    if (final) return parts.length ? chalk.dim(`  ${parts.join(" · ")}`) : "";
    if (this.pausing) return chalk.yellow("  Pausing — saving your progress…");
    if (etaSeconds !== undefined) parts.push(`${humanDuration(etaSeconds)} left`);
    parts.push("Ctrl+C to pause");
    return chalk.dim(`  ${parts.join(" · ")}`);
  }

  // ─── Plain (CI / piped) ───────────────────────────────────────────────────

  private printPlain(): void {
    for (const step of this.state.steps) {
      const key = `${step.id}:${step.status}`;
      if (step.status === "waiting" || this.printedSteps.has(key)) continue;
      if (step.status === "done" && !this.printedSteps.has(`${step.id}:active`)) {
        this.printedSteps.add(`${step.id}:active`);
        console.log(`• ${step.label}`);
      }
      this.printedSteps.add(key);
      if (step.status === "active") console.log(`• ${step.label}${step.total > 1 ? ` (${step.total})` : ""}`);
    }
    const { done, total } = this.state.answers;
    if (total > 0) {
      const pct = Math.floor((done / total) * 10) * 10;
      if (pct > this.lastPlainPercent && pct > 0 && pct < 100) {
        this.lastPlainPercent = pct;
        const eta = this.state.etaSeconds !== undefined ? `, ${humanDuration(this.state.etaSeconds)} left` : "";
        console.log(`  ${done} of ${total} AI answers${eta}`);
      }
    }
    if (this.state.notice && this.state.notice !== this.lastPlainNotice) console.log(`  ${this.state.notice}`);
    this.lastPlainNotice = this.state.notice;
  }
}

function bar(ratio: number): string {
  const filled = Math.round(Math.max(0, Math.min(1, ratio)) * BAR_WIDTH);
  return chalk.cyan("━".repeat(filled)) + chalk.dim("─".repeat(BAR_WIDTH - filled));
}

/** Truncate to the terminal width, ignoring color codes, so lines never wrap. */
function fit(line: string, width: number): string {
  // eslint-disable-next-line no-control-regex
  const visible = line.replace(/\x1b\[[0-9;]*m/g, "");
  if (visible.length <= width) return line;
  let out = "";
  let shown = 0;
  // eslint-disable-next-line no-control-regex
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith("\x1b[")) { out += part; continue; }
    const room = width - 1 - shown;
    if (room <= 0) continue;
    out += part.slice(0, room);
    shown += Math.min(part.length, room);
  }
  return `${out}…\x1b[0m`;
}
