import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import { startUiServer, type UiServer } from "../src/ui/server.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findAiApps, scanPlaces } from "../src/app/ai.js";

/** Raw request so the Host header can be set (fetch doesn't allow it). */
function request(url: string, opts: { method?: string; headers?: Record<string, string>; body?: string } = {}): Promise<{ status: number; body: string; headers: http.IncomingHttpHeaders }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: opts.method ?? "GET", headers: opts.headers }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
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
    // setup-flow.js is inlined, so the page stays one response.
    expect(res.body).toContain("globalThis.DocAgentFlow");
    expect(res.body).not.toContain("<!--docagent:");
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
    const { docsToken } = JSON.parse((await request(`${base}/api/setup`, { headers: { "X-DocAgent-Token": token } })).body);
    expect((await request(`${base}/docs/wrong/html/index.html`)).status).toBe(403);
    const res = await request(`${base}/docs/${docsToken}/..%2F..%2F..%2Fetc%2Fpasswd`);
    expect([403, 404]).toContain(res.status);
    expect(res.body).not.toContain("root:");
  });

  it("keeps docs pages apart from the app: own key, sandboxed, no network", async () => {
    const { docsToken } = JSON.parse((await request(`${base}/api/setup`, { headers: { "X-DocAgent-Token": token } })).body);
    expect(docsToken).toBeTruthy();
    expect(docsToken).not.toBe(token);
    // The API key doesn't open docs, so it never needs to appear in a docs page's address.
    expect((await request(`${base}/docs/${token}/p/latest/html/index.html`)).status).toBe(403);
    const res = await request(`${base}/docs/${docsToken}/unknown/latest/html/index.html`);
    const csp = String(res.headers["content-security-policy"] ?? "");
    expect(csp).toMatch(/(^|; )sandbox /);
    expect(csp).not.toContain("allow-same-origin");
    expect(csp).toContain("connect-src 'none'");
    // …and the docs key doesn't open the API.
    expect((await request(`${base}/api/setup`, { headers: { "X-DocAgent-Token": docsToken } })).status).toBe(403);
  });

  it("starts only the plan the page showed, even when plans overlap", async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-plan-"));
    fs.cpSync(path.resolve("tests/fixtures/sample-repo"), repo, { recursive: true });
    const call = async (p: string, body: unknown) => {
      const r = await request(`${base}${p}`, { method: "POST", headers: { "X-DocAgent-Token": token, "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { status: r.status, json: JSON.parse(r.body || "{}") };
    };
    try {
      const plan = (out: string) => call("/api/plan", { source: repo, llm: { provider: "none" }, outputs: ["assistant"], outputRoot: path.join(repo, out) });
      // The user changed the output folder while the first plan was still being read.
      const [first, second] = await Promise.all([plan("old-out"), plan("new-out")]);
      expect(second.status).toBe(200);
      expect(second.json.outputRoot).toBe(path.join(repo, "new-out"));
      if (!first.json.superseded) expect(first.json.planId).not.toBe(second.json.planId);
      const stale = await call("/api/start", { planId: first.json.planId ?? -1 });
      expect(stale.status).toBe(400);
      expect(stale.json.error).toMatch(/plan changed/);
    } finally {
      await call("/api/reset", {});
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
