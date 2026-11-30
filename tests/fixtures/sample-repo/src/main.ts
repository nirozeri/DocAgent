import { EventEmitter } from "node:events";

/**
 * Main application entry point.
 * Manages the lifecycle of the documentation generation process.
 */
export class App {
  private name: string;
  private emitter: EventEmitter;

  constructor(name: string) {
    this.name = name;
    this.emitter = new EventEmitter();
  }

  /** Start the application. */
  async start(): Promise<void> {
    this.emitter.emit("start", { name: this.name });
  }

  /** Get the application name. */
  getName(): string {
    return this.name;
  }
}

/** Helper function to create a configured app instance. */
export async function createApp(config: { name: string }): Promise<App> {
  const app = new App(config.name);
  await app.start();
  return app;
}
