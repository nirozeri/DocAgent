import type { ExecutionResult, ProgressEvent, Reporter } from "../models/index.js";

export class ReporterRegistry {
  private reporters: Reporter[] = [];

  register(reporter: Reporter): void {
    this.reporters.push(reporter);
  }

  emit(event: ProgressEvent): void {
    for (const reporter of this.reporters) {
      try {
        reporter.onEvent(event);
      } catch {
        // reporter errors never crash the run
      }
    }
  }

  async finalize(result: ExecutionResult): Promise<void> {
    for (const reporter of this.reporters) {
      try {
        await reporter.finalize(result);
      } catch {
        // best effort
      }
    }
  }
}

export function createEvent(type: ProgressEvent["type"], data: Record<string, unknown> = {}): ProgressEvent {
  return { type, timestamp: new Date().toISOString(), data };
}
