import readline from "node:readline";
import chalk from "chalk";

/**
 * Tiny prompt helpers sharing one readline interface (separate interfaces
 * per question drop buffered input when stdin is piped).
 */
export class Asker {
  private rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  private lines: string[] = [];
  private waiting: Array<(line: string) => void> = [];
  private closed = false;

  constructor() {
    this.rl.on("line", (line) => {
      const next = this.waiting.shift();
      if (next) next(line);
      else this.lines.push(line);
    });
    // On EOF (e.g. piped input ran out) accept defaults instead of hanging.
    this.rl.on("close", () => {
      this.closed = true;
      for (const resolve of this.waiting.splice(0)) resolve("");
    });
  }

  async text(question: string, defaultValue = ""): Promise<string> {
    const hint = defaultValue ? chalk.dim(`(${defaultValue})`) : "";
    const label = question.trim();
    process.stdout.write(`   ${chalk.cyan("›")} ${label ? `${label} ` : ""}${hint}${hint ? " " : ""}`);
    const answer = (await this.readLine()).trim();
    return answer || defaultValue;
  }

  async confirm(question: string, defaultYes = true): Promise<boolean> {
    const answer = (await this.text(`${question} ${chalk.dim(defaultYes ? "[Y/n]" : "[y/N]")}`)).toLowerCase();
    if (!answer) return defaultYes;
    return answer.startsWith("y");
  }

  /** Numbered single choice. Returns the chosen option's value. Options with a `group` get a heading when the group changes. */
  async choose<T>(
    question: string,
    options: Array<{ label: string; value: T; hint?: string; group?: string }>,
    defaultIndex = 0,
    opts: { describe?: (index: number) => string } = {},
  ): Promise<T> {
    if (question.trim()) console.log(`   ${chalk.bold(question.trim())}`);
    const width = Math.max(...options.map((o) => o.label.length));
    options.forEach((o, i) => {
      if (o.group && o.group !== options[i - 1]?.group) console.log(`${i ? "\n" : ""}   ${chalk.bold(o.group)}`);
      const marker = i === defaultIndex ? chalk.green("›") : " ";
      console.log(`  ${marker} ${i + 1}) ${o.label.padEnd(width)}${o.hint ? `  ${chalk.dim(o.hint)}` : ""}`);
      const extra = opts.describe?.(i);
      if (extra) console.log(extra);
    });
    for (;;) {
      const answer = await this.text("  Type a number", String(defaultIndex + 1));
      const n = parseInt(answer, 10);
      if (n >= 1 && n <= options.length) return options[n - 1]!.value;
      if (this.closed) return options[defaultIndex]!.value;
      console.log(chalk.yellow(`  Please type a number from 1 to ${options.length}.`));
    }
  }

  /** Numbered checklist; the user types numbers to toggle, Enter to accept. */
  async checklist<T>(
    question: string,
    options: Array<{ label: string; value: T; checked: boolean; hint?: string }>,
    prompt = "  Press Enter to accept, or type numbers to toggle (e.g. 2 4)",
  ): Promise<T[]> {
    const state = options.map((o) => o.checked);
    for (;;) {
      if (question.trim()) console.log(`   ${chalk.bold(question.trim())}`);
      options.forEach((o, i) => {
        const box = state[i] ? chalk.green("[✓]") : chalk.dim("[ ]");
        console.log(`   ${box} ${i + 1}) ${o.label}`);
        if (o.hint) console.log(chalk.dim(`          ${o.hint}`));
      });
      const answer = await this.text(prompt);
      if (!answer || this.closed) break;
      for (const tok of answer.split(/[\s,]+/)) {
        const n = parseInt(tok, 10);
        if (n >= 1 && n <= options.length) state[n - 1] = !state[n - 1];
      }
      console.log("");
    }
    return options.filter((_, i) => state[i]).map((o) => o.value);
  }

  close(): void {
    this.rl.close();
  }

  private readLine(): Promise<string> {
    const buffered = this.lines.shift();
    if (buffered !== undefined) return Promise.resolve(buffered);
    if (this.closed) return Promise.resolve("");
    return new Promise((resolve) => this.waiting.push(resolve));
  }
}
