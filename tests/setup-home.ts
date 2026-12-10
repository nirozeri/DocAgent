import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll } from "vitest";

/**
 * Every test file gets its own DocAgent home, so runs made by tests never
 * land in your real project list or remembered settings (~/.docagent).
 * Tests that need a specific home still set DOCAGENT_HOME themselves.
 */
const home = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-test-home-"));
process.env["DOCAGENT_HOME"] = home;
afterAll(() => fs.rmSync(home, { recursive: true, force: true }));
