import fsp from "node:fs/promises";
import path from "node:path";
import type { ExecutionResult, ProgressEvent, Reporter } from "../models/index.js";

export class JsonReporter implements Reporter {
  name = "json";
  private outputDir: string;

  constructor(outputDir: string) {
    this.outputDir = outputDir;
  }

  onEvent(_event: ProgressEvent): void {
    // JSON reporter only writes on finalize
  }

  async finalize(result: ExecutionResult): Promise<void> {
    const reportPath = path.join(this.outputDir, "report.json");
    await fsp.mkdir(this.outputDir, { recursive: true });
    await fsp.writeFile(reportPath, JSON.stringify(result, null, 2), "utf-8");
  }
}
