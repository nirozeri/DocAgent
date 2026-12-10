import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findAiApps, scanPlaces } from "../src/app/ai.js";

/** Raw request so the Host header can be set (fetch doesn't allow it). */
function request(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: opts.method ?? "GET", headers: opts.headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe("browser UI server", () => {
  let server: UiServer;
  let base: string;
  let token: string;

  beforeAll(async () => {
    server = await startUiServer();
    const url = new URL(server.url);
    base = `${url.protocol}//${url.host}`;
    token = url.hash.slice(1);
  });

  afterAll(() => server.close());

  it("listens on localhost only and serves the page", async () => {
    expect(new URL(server.url).hostname).toBe("127.0.0.1");
    const res = await request(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.body).toContain("Let's document your code");
  });

  it("rejects API calls without the session key", async () => {
    expect((await request(`${base}/api/setup`)).status).toBe(403);
    expect((await request(`${base}/api/setup`, { headers: { "X-DocAgent-Token": "wrong" } })).status).toBe(403);
    expect((await request(`${base}/api/events?t=wrong`)).status).toBe(403);
  });

  it("guards the settings rescan with the session key", async () => {
    expect((await request(`${base}/api/connections`, { method: "POST" })).status).toBe(403);
    expect((await request(`${base}/api/connections`, { method: "POST", headers: { "X-DocAgent-Token": "wrong" } })).status).toBe(403);
  });

  it("serves the settings button and lists what a rescan checks", async () => {
    expect((await request(`${base}/`)).body).toContain('id="navSettings"');
    const places = scanPlaces().join(" | ");
    for (const app of ["Ollama", "LM Studio", "Jan", "LiteLLM", "GPT4All", "KoboldCpp", "vLLM", "llama.cpp", "AWS", "ANTHROPIC_API_KEY", "OPENAI_API_KEY", "Codex"]) expect(places).toContain(app);
  });

  it("recognises AI apps it can't call and says what to use instead", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-apps-"));
    try {
      const bin = path.join(home, "bin"); const apps = path.join(home, "Applications");
      fs.mkdirSync(bin); fs.mkdirSync(path.join(home, ".codex")); fs.mkdirSync(path.join(apps, "ChatGPT.app"), { recursive: true });
      fs.writeFileSync(path.join(bin, "codex"), ""); fs.writeFileSync(path.join(bin, "claude"), "");
      fs.writeFileSync(path.join(home, ".codex", "config.toml"), 'model_provider = "amazon-bedrock"\n');
      const found = findAiApps({ home, pathDirs: [bin], apps });
      expect(found.find((a) => a.name === "Codex")?.note).toMatch(/pick “Codex on this computer”/);
      expect(found.find((a) => a.name === "Claude Code")).toBeTruthy();
      expect(found.find((a) => a.name === "ChatGPT desktop app")?.kind).toBe("chat");
      expect(found.some((a) => a.name === "Claude desktop app")).toBe(false);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });

  it("rejects requests addressed to another host name (DNS rebinding)", async () => {
    const res = await request(`${base}/`, { headers: { Host: "evil.example:80" } });
    expect(res.status).toBe(403);
  });

  it("answers API calls with the key", async () => {
    const res = await request(`${base}/api/check-source`, {
      method: "POST",
      headers: { "X-DocAgent-Token": token, "Content-Type": "application/json" },
      body: JSON.stringify({ source: "/definitely/not/here" }),
    });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body).problem).toMatch(/no folder/);
  });

  it("only serves generated docs with the key in the path, and never outside the output folder", async () => {
    expect((await request(`${base}/docs/wrong/html/index.html`)).status).toBe(403);
    const res = await request(`${base}/docs/${token}/..%2F..%2F..%2Fetc%2Fpasswd`);
    expect([403, 404]).toContain(res.status);
    expect(res.body).not.toContain("root:");
  });
});
