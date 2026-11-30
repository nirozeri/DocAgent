import fs from "node:fs";
import path from "node:path";
import type { InlineDocsMode, LLMConfig, OutputFormat } from "../models/index.js";
import { cacheDir } from "../source/index.js";

/** Last choices made in the setup wizard, offered as defaults next time. Never contains secrets. */
export interface UserSettings {
  source?: string;
  /** Folder chosen for the docs (each project and run gets a folder inside). */
  outputRoot?: string;
  llm?: Omit<LLMConfig, "apiKey">;
  formats?: OutputFormat[];
  /** `true` in settings saved by older versions means "branch". */
  inlineDocs?: boolean | InlineDocsMode;
  /** Measured seconds per AI answer, keyed "provider:model" — makes time estimates realistic. */
  speeds?: Record<string, number>;
}

function settingsPath(): string {
  return path.join(cacheDir(), "settings.json");
}

export function loadUserSettings(): UserSettings {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), "utf-8")) as UserSettings;
  } catch {
    return {};
  }
}

export function saveUserSettings(settings: UserSettings): void {
  const { apiKey: _secret, ...llm } = (settings.llm ?? {}) as LLMConfig;
  const safe: UserSettings = { ...settings, llm: settings.llm ? llm : undefined };
  try {
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.writeFileSync(settingsPath(), JSON.stringify(safe, null, 2), { encoding: "utf-8", mode: 0o600 });
  } catch {
    // best effort — settings are a convenience only
  }
}
