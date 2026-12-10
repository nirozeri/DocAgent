import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, test } from "vitest";
import type { Browser, Page } from "playwright-core";

/**
 * Smoke test of the browser flow: Project → AI → Start, the result screen's
 * "keep fresh" offer, and the optional review detour. Uses an installed Chrome
 * (or DOCAGENT_E2E_CHANNEL) and runs without an AI, in a throwaway HOME.
 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-e2e-"));
const repo = path.join(tmp, "repo");
const out = path.join(tmp, "out");
let browser: Browser;
let page: Page;
let close: () => void;

beforeAll(async () => {
  fs.cpSync(path.resolve("tests/fixtures/sample-repo"), repo, { recursive: true });
  process.env["HOME"] = path.join(tmp, "home");
  process.env["DOCAGENT_HOME"] = path.join(tmp, "home", ".docagent");
  const { startUiServer } = await import("../../src/ui/server.js");
  const { chromium } = await import("playwright-core");
  const server = await startUiServer({});
  close = () => server.close();
  browser = await chromium.launch({ channel: process.env["DOCAGENT_E2E_CHANNEL"] ?? "chrome", headless: true });
  page = await browser.newPage();
  await page.goto(server.url);
  await page.waitForFunction(() => document.getElementById("version")?.textContent, null, { timeout: 60_000 });
}, 90_000);

afterAll(async () => {
  await browser?.close();
  close?.();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const steps = async () => (await page.locator("#steps").innerText()).replace(/\s+/g, " ").trim();

test("new project in three steps", async () => {
  await page.click("#railNew");
  await page.fill("#src", repo);
  expect(await steps()).toContain("Project");
  await page.click("#next");
  await page.waitForSelector("text=Pick an AI");
  await page.locator('[data-ai="none"]').click();
  await page.click("#next");
  await page.waitForSelector("text=What would you like?");
  await page.waitForFunction(() => !document.body.innerText.includes("Reading the code"), null, { timeout: 30_000 });
  expect(await steps()).toMatch(/3 Start$/);

  await page.locator('[data-preset="ai"]').click();
  expect(await page.locator("dl.summary dd").nth(3).innerText()).toBe("AI assistant files");
  await page.locator("#customize summary").click();
  await page.fill("#outRoot", out);
  await page.click("#start");
  await page.waitForSelector("text=Docs updated", { timeout: 60_000 });

  const files = fs.readdirSync(path.join(out, "repo", "latest"));
  expect(files).toContain("AGENTS.md");
  expect(files).not.toContain("html");
  // Not a git repository: the offer is "while I work", not commits or GitHub Actions.
  await page.waitForSelector("text=Keep these docs fresh?");
  expect(await page.locator('[data-keep-offer="github"]').count()).toBe(0);
  await page.locator('[data-keep-offer="no"]').click();
  expect(await page.locator("text=Keep these docs fresh?").count()).toBe(0);
}, 120_000);

test("checking the current docs is an optional detour from step 1", async () => {
  await page.click("#railNew");
  await page.fill("#src", repo);
  await page.click("#health");
  await page.waitForSelector("text=How the docs look today", { timeout: 30_000 });
  expect(await steps()).toMatch(/^1 Project/);
  await page.click("#skip");
  await page.waitForSelector("text=Pick an AI");
}, 60_000);
