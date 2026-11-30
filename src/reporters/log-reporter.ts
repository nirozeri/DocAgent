import fsp from "node:fs/promises";
import path from "node:path";
import type { ExecutionResult, ProgressEvent, Reporter } from "../models/index.js";

export class LogReporter implements Reporter {
  name = "log";
  private logPath: string;
  private buffer: string[] = [];

  constructor(outputDir: string) {
    this.logPath = path.join(outputDir, "docagent.log");
  }

  onEvent(event: ProgressEvent): void {
    this.buffer.push(`[${event.timestamp}] ${event.type} ${JSON.stringify(event.data)}`);
    if (this.buffer.length >= 20) {
      void this.flush();
    }
  }

  async finalize(_result: ExecutionResult): Promise<void> {
    await this.flush();
  }

  private async flush(): Promise<void> {
    if (this.buffer.length === 0) return;
    const content = this.buffer.join("\n") + "\n";
    this.buffer = [];
    try {
      await fsp.mkdir(path.dirname(this.logPath), { recursive: true });
      await fsp.appendFile(this.logPath, content, "utf-8");
    } catch {
      // log write failure is non-fatal
    }
  }
}
