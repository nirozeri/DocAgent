import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LLMConfig } from "../models/index.js";
import type { ProviderName } from "../llm/index.js";
import { loadUserSettings } from "../config/user-settings.js";
import { defaultOutputDir } from "../config/index.js";
import type { EngineResult } from "../engine.js";
import { ProgressTracker, type ProgressState } from "../app/progress.js";
import {
  COMMENT_CHOICES, KEEP_CHOICES, keepChoiceFor, keepTriggers, type KeepChoice, OUTPUT_CHOICES, choicesFor, formatsFor, normalizeSource, toInlineDocsMode, executeRun, prepareRun, rememberRun, type OutputChoice, type PlanSummary, type PreparedRun,
} from "../app/session.js";
import {
  RECOMMENDED_OLLAMA_MODEL, aiLabel, defaultRegion, detectAiOptions, downloadOllamaModel, listModels, findAiApps, pickDefaultAi, scanPlaces, startOllama, testConnection,
} from "../app/ai.js";
import { openInBrowser, revealInFileManager } from "../app/open.js";
import { forgetProject, getProject, listProjects, projectId } from "../app/projects.js";
import { projectDetail, runDir, summarizeProject, type ProjectSummary } from "./projects.js";
import { disableAuto, enableAuto, writeCiFiles } from "../auto/index.js";
import { ALL_CI_TARGETS, CI_TARGETS, applyFollowUp, availableTriggers, docsStatus, type CiTarget, type FollowUpResult } from "../auto/index.js";
import { isRemoteRepo } from "../source/index.js";
import { VERSION } from "../version.js";

/**
 * `docagent ui`: a small local web server for the browser version of the setup
 * and run screens. It only listens on 127.0.0.1, and every request must carry a
 * random per-session token, so other machines and other websites can't drive it.
 */

export interface UiServer {
  url: string;
  close(): void;
}

type Phase = "idle" | "preparing" | "ready" | "running" | "done" | "paused" | "failed";

interface Outcome {
  projectId: string;
  runName: string;
  status: EngineResult["status"];
  elapsedSeconds: number;
  answers: number;
  skipped: number;
  outputDir: string;
  overview?: string;
  has: { website: boolean; assistant: boolean; markdown: boolean; readme: boolean };
  skippedFiles: string[];
  auto?: FollowUpResult;
  inline?: { mode: "branch" | "direct"; branch?: string; files: number; skippedChanged: number; skippedReason?: string; repoPath: string };
  error?: string;
}

interface Job {
  phase: Phase;
  /** The project being prepared / run / just finished. */
  projectId?: string;
  /** Automatic updates / CI files to set up once the run has finished. */
  followUp?: { keep: KeepChoice; ci: CiTarget[] };
  prepared?: PreparedRun;
  /** Which /api/plan call produced `prepared`. */
  planId?: number;
  tracker?: ProgressTracker;
  summary?: PlanSummary;
  outcome?: Outcome;
  status?: string;
  download?: { model: string; percent: number; error?: string };
}

const MAX_BODY = 1_000_000;

/** For generated docs: sandboxed (no same-origin access), no network except the diagram library. */
export const DOCS_CSP = [
  "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-downloads",
  "default-src 'none'",
  "script-src 'unsafe-inline' https://cdn.jsdelivr.net",
  "style-src 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join("; ");

export async function startUiServer(opts: { port?: number } = {}): Promise<UiServer> {
  const token = randomBytes(24).toString("base64url");
  // Docs links carry their own key, so the API key never appears in a generated page's address.
  const docsToken = randomBytes(24).toString("base64url");
  const page = await loadPage();
  const job: Job = { phase: "idle" };
  let planSeq = 0;
  const clients = new Set<http.ServerResponse>();
  let port = 0;

  const send = (msg: Record<string, unknown>) => {
    const line = `data: ${JSON.stringify(msg)}\n\n`;
    for (const c of clients) c.write(line);
  };
  const snapshot = () => ({
    type: "snapshot",
    phase: job.phase,
    projectId: job.projectId,
    summary: job.summary && { ...job.summary, planId: job.planId },
    progress: job.tracker?.snapshot(),
    outcome: job.outcome,
    status: job.status,
    download: job.download,
  });

  /** Reviews from this session, so the plan is written from the same facts the user just saw. */
  const reviews = new Map<string, import("../app/assess.js").Assessment>();
  const busyWith = (id: string) => (job.phase === "running" || job.phase === "preparing") && job.projectId === id;
  const requireProject = async (b: Record<string, unknown>) => {
    const rec = await getProject(String(b["id"] ?? ""));
    if (!rec) throw new UserError("That project isn't in the list any more.");
    return rec;
  };
  /** A run folder of a registered project — the only folders the browser may open or read. */
  const knownRunDir = async (id: string | undefined, run: string): Promise<string | null> => {
    const rec = id ? await getProject(id) : undefined;
    if (!rec) return null;
    const summary = await summarizeProject(rec);
    return runDir(summary.projectDir, run);
  };

  const api: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
    "GET /api/setup": async () => {
      const settings = loadUserSettings();
      const ai = await detectAiOptions();
      return {
        version: VERSION,
        docsToken,
        lastSource: settings.source ?? "",
        outputRoot: settings.outputRoot ?? defaultOutputDir(),
        lastModel: settings.llm?.model,
        lastRegion: (settings.llm as LLMConfig | undefined)?.region,
        lastBaseUrl: (settings.llm as LLMConfig | undefined)?.baseUrl,
        outputs: OUTPUT_CHOICES,
        selectedOutputs: choicesFor(settings.formats),
        comments: COMMENT_CHOICES,
        keepChoices: KEEP_CHOICES,
        ciTargets: ALL_CI_TARGETS.map((id) => ({ id, title: CI_TARGETS[id].title })),
        selectedComments: toInlineDocsMode(settings.inlineDocs),
        ai,
        defaultAi: pickDefaultAi(ai, settings.llm as LLMConfig | undefined),
        region: defaultRegion(),
        canBrowse: process.platform === "darwin" || hasZenity(),
        recommendedOllamaModel: RECOMMENDED_OLLAMA_MODEL,
        phase: job.phase,
      };
    },
    "POST /api/ai-options": async () => detectAiOptions(),
    "POST /api/connections": async () => ({ options: await detectAiOptions(), apps: findAiApps(), scanned: scanPlaces(), scannedAt: new Date().toISOString() }),
    "POST /api/models": async (b) => listModels(toLLM({ provider: b["provider"] }).provider as ProviderName, { region: str(b["region"]), baseUrl: str(b["baseUrl"]), apiKey: str(b["apiKey"]) }),
    "POST /api/test": async (b) => ({ problem: await testConnection(toLLM(b["llm"])) }),
    "POST /api/ollama/start": async () => { await startOllama(); return { ok: true }; },
    "POST /api/ollama/download": async () => {
      if (job.download && job.download.percent < 100 && !job.download.error) return { ok: true };
      const model = RECOMMENDED_OLLAMA_MODEL.id;
      job.download = { model, percent: 0 };
      send({ type: "download", ...job.download });
      downloadOllamaModel(model, (percent) => { job.download = { model, percent }; send({ type: "download", ...job.download }); })
        .catch((e: Error) => { job.download = { model, percent: 0, error: e.message }; send({ type: "download", ...job.download }); });
      return { ok: true };
    },
    "POST /api/browse": async (b) => ({ path: await pickFolder(b["purpose"] === "output" ? "Choose where to save the docs" : "Choose the project to document") }),
    "POST /api/assess": async (b) => {
      const source = normalizeSource(String(b["source"] ?? ""));
      const problem = checkSource(source);
      if (problem) throw new UserError(problem);
      const { assessProject } = await import("../app/assess.js");
      const a = await assessProject(source, { branch: str(b["branch"]), onStatus: (m) => send({ type: "status", message: m }) });
      reviews.set(source, a);
      return a;
    },
    "POST /api/fix-plan": async (b) => {
      const source = normalizeSource(String(b["source"] ?? ""));
      const { assessProject } = await import("../app/assess.js");
      const { createFixPlan } = await import("../app/plan.js");
      const a = reviews.get(source) ?? await assessProject(source, { branch: str(b["branch"]) });
      reviews.set(source, a);
      const llm = b["llm"] ? toLLM(b["llm"]) : undefined;
      if (llm && llm.provider !== "none") send({ type: "status", message: `Writing a plan with ${aiLabel(llm)}…` });
      return createFixPlan(a, llm);
    },
    "POST /api/check-source": async (b) => ({ problem: checkSource(String(b["source"] ?? "")) }),
    "POST /api/auto-options": async (b) => {
      const source = normalizeSource(String(b["source"] ?? ""));
      if (!source || isRemoteRepo(source) || checkSource(source)) return { remote: true, commit: "Automatic updates need the project on this computer.", save: "Automatic updates need the project on this computer.", current: "manual" };
      const repo = path.resolve(source);
      const [allowed, status] = await Promise.all([availableTriggers(repo), docsStatus(repo)]);
      return {
        remote: false,
        ...allowed,
        current: keepChoiceFor(status.auto?.triggers),
        status: { upToDate: status.upToDate, commitsBehind: status.commitsBehind, latest: status.latest, hooks: status.hooks, watcher: Boolean(status.watcher) },
      };
    },
    "POST /api/plan": async (b) => {
      if (job.phase === "running") throw new UserError("DocAgent is already busy with a project.");
      // A newer plan (the user changed a choice) replaces one still being prepared; only the newest may become the run.
      const seq = ++planSeq;
      // "Update now" on a known project reuses its last choices; the setup flow sends its own.
      const rec = str(b["projectId"]) ? await getProject(str(b["projectId"])!) : undefined;
      if (str(b["projectId"]) && !rec) throw new UserError("That project isn't in the list any more.");
      const outputs = (Array.isArray(b["outputs"]) ? b["outputs"] : []) as OutputChoice[];
      const formats = outputs.length ? formatsFor(outputs) : rec?.formats ?? formatsFor(["assistant"]);
      const inlineDocs = b["comments"] !== undefined ? toInlineDocsMode(b["comments"]) : rec?.inlineDocs ?? "off";
      const keep = (KEEP_CHOICES.some((c) => c.id === b["keep"]) ? b["keep"] : "manual") as KeepChoice;
      const ci = (Array.isArray(b["ci"]) ? b["ci"] : []).filter((t): t is CiTarget => (ALL_CI_TARGETS as unknown[]).includes(t));
      if (rec?.llm && rec.llm.provider !== "none") {
        const problem = await testConnection(rec.llm as LLMConfig);
        if (problem) throw new UserError(`Couldn't reach the AI (${aiLabel(rec.llm as LLMConfig)}): ${problem.split("\n")[0]}\nChange the AI in Settings, or sign in / set the API key and try again.`);
      }
      if (seq !== planSeq) return { superseded: true };
      const tracker = new ProgressTracker();
      Object.assign(job, { phase: "preparing", tracker, summary: undefined, outcome: undefined, prepared: undefined, planId: undefined, status: "Getting ready…", projectId: rec?.id });
      send(snapshot());
      const current = () => seq === planSeq;
      try {
        const prepared = await prepareRun({
          source: rec?.source ?? String(b["source"] ?? ""),
          branch: rec?.branch ?? str(b["branch"]),
          outputDir: str(b["outputRoot"]) ? normalizeSource(str(b["outputRoot"])!) : rec?.outputRoot,
          llm: b["llm"] ? toLLM(b["llm"]) : (rec?.llm as LLMConfig | undefined) ?? { provider: "none", model: "" },
          formats,
          inlineDocs,
          fresh: b["fresh"] === true,
        }, { reporters: [tracker], onStatus: (m) => { if (!current()) return; job.status = m; send({ type: "status", message: m }); } });
        // Replaced by a newer plan while reading the code: drop this one (the newer plan owns the job).
        if (!current()) return { superseded: true };
        if (prepared.plan.files === 0) {
          throw new UserError("I couldn't find any code in that folder. DocAgent understands TypeScript, JavaScript, Python, Java, Kotlin, Go, Rust, C, C++ and C#.");
        }
        const followUp = rec || prepared.resolved.cloned ? undefined : { keep, ci };
        Object.assign(job, { phase: "ready", prepared, tracker, summary: prepared.summary, planId: seq, status: undefined, followUp, projectId: projectIdOf(prepared) });
        send(snapshot());
        return { ...prepared.summary, planId: seq };
      } catch (error) {
        if (current()) {
          Object.assign(job, { phase: "idle", status: undefined, tracker: undefined });
          send(snapshot());
        }
        throw error;
      }
    },
    "POST /api/start": async (b) => {
      const prepared = job.prepared;
      const tracker = job.tracker;
      if (job.phase !== "ready" || !prepared || !tracker) throw new UserError("Choose a project first.");
      // The browser names the plan it showed; never start a different one (e.g. with an older output folder).
      if (b["planId"] !== undefined && b["planId"] !== job.planId) throw new UserError("The plan changed while you were choosing. Check it and press Start again.");
      job.phase = "running";
      tracker.subscribe((progress) => send({ type: "progress", progress }));
      send(snapshot());
      executeRun(prepared).then(async (result) => {
        rememberRun(prepared, result, { secondsPerAnswer: tracker.secondsPerAnswer(), answers: tracker.snapshot().answers.done });
        job.outcome = await outcomeOf(result, prepared, tracker.snapshot());
        const status = job.outcome.status;
        const finished = status === "completed" || status === "completed-with-errors";
        if (finished && job.followUp) {
          job.outcome.auto = await applyFollowUp({
            repoPath: prepared.resolved.repoPath,
            llm: prepared.config.llm,
            formats: prepared.config.formats,
            inlineDocs: prepared.config.inlineDocs,
            outputRoot: path.dirname(prepared.folder.projectDir),
            branch: prepared.resolved.branch,
          }, { triggers: keepTriggers(job.followUp.keep), ci: job.followUp.ci }).catch((e: Error) => ({ triggers: [], turnedOff: false, problems: [e.message], notes: [], ciFiles: [] }));
        }
        job.phase = status === "paused" ? "paused" : status === "failed" ? "failed" : "done";
        job.prepared = undefined;
        send(snapshot());
      }).catch((e: unknown) => {
        // Never leave the screen on "running" if something unexpected breaks.
        job.outcome = { projectId: projectIdOf(prepared), runName: path.basename(prepared.config.outputDir), status: "failed", elapsedSeconds: tracker.snapshot().elapsedSeconds, answers: 0, skipped: 0, outputDir: prepared.config.outputDir, has: { website: false, assistant: false, markdown: false, readme: false }, skippedFiles: [], error: e instanceof Error ? e.message : String(e) };
        job.phase = "failed";
        job.prepared = undefined;
        send(snapshot());
      });
      return { ok: true };
    },
    "POST /api/pause": async () => { job.prepared?.engine.pause(); return { ok: true }; },
    "POST /api/reset": async () => {
      if (job.phase === "running") throw new UserError("Pause the current run first.");
      planSeq++; // a plan still being prepared must not come back as the job
      Object.assign(job, { phase: "idle", prepared: undefined, planId: undefined, tracker: undefined, summary: undefined, outcome: undefined, status: undefined, projectId: undefined });
      send(snapshot());
      return { ok: true };
    },
    "POST /api/open": async (b) => {
      const dir = await knownRunDir(str(b["project"]) ?? job.outcome?.projectId, str(b["run"]) ?? job.outcome?.runName ?? "latest");
      if (!dir) throw new UserError("There are no docs to open yet.");
      if (b["what"] === "folder") revealInFileManager(path.join(dir, "run.json"));
      else openInBrowser(path.join(dir, "html", "index.html"));
      return { ok: true };
    },
    "GET /api/projects": async () => {
      const list = await listProjects();
      const summaries = await Promise.all(list.map((p) => summarizeProject(p, { runningHere: busyWith(p.id) }).catch(() => null)));
      return { projects: sortProjects(summaries.filter((x): x is ProjectSummary => x !== null)), job: { phase: job.phase, projectId: job.projectId } };
    },
    "POST /api/project": async (b) => {
      const rec = await requireProject(b);
      return projectDetail(rec, { runningHere: busyWith(rec.id) });
    },
    "POST /api/project/forget": async (b) => {
      const rec = await requireProject(b);
      if (busyWith(rec.id)) throw new UserError("Pause the run first.");
      if (!rec.remote) await disableAuto(rec.source).catch(() => undefined);
      await forgetProject(rec.id);
      return { ok: true };
    },
    "POST /api/project/auto": async (b) => {
      const rec = await requireProject(b);
      if (rec.remote) throw new UserError("Automatic updates need the project on this computer.");
      const triggers = (Array.isArray(b["triggers"]) ? b["triggers"] : []).filter((t): t is "commit" | "save" => t === "commit" || t === "save");
      if (!triggers.length) { await disableAuto(rec.source); return { triggers: [], problems: [], notes: [] }; }
      const res = await enableAuto(rec.source, {
        triggers,
        llm: (rec.llm as LLMConfig | undefined) ?? { provider: "none", model: "" },
        formats: rec.formats ?? formatsFor(["assistant"]),
        comments: rec.inlineDocs && rec.inlineDocs !== "off" ? "branch" : "off",
        outputRoot: rec.outputRoot,
      });
      return { triggers: res.config.triggers, problems: res.problems, notes: res.notes };
    },
    "POST /api/project/readme": async (b) => {
      const rec = await requireProject(b);
      if (rec.remote) throw new UserError("Save the README in a clone of the repository.");
      const content = typeof b["content"] === "string" ? b["content"] : null;
      if (content === null || !content.trim()) throw new UserError("The README is empty.");
      if (content.length > 500_000) throw new UserError("That README is too long to save.");
      const target = b["target"] === "readme" ? "README.md" : "README.draft.md";
      const file = path.join(rec.source, target);
      if (target === "README.md" && fs.existsSync(file) && b["replace"] !== true) throw new UserError("README.md already exists — confirm that you want to replace it.");
      // The draft's own header comment is for the draft only.
      const text = target === "README.md" ? content.replace(/^<!-- Draft written by DocAgent[^>]*-->\s*/, "") : content;
      await fsp.writeFile(file, text.endsWith("\n") ? text : text + "\n", "utf-8");
      return { file };
    },
    "POST /api/project/ci": async (b) => {
      const rec = await requireProject(b);
      if (rec.remote) throw new UserError("Add CI files from a clone of the repository.");
      const targets = (Array.isArray(b["targets"]) ? b["targets"] : []).filter((t): t is CiTarget => (ALL_CI_TARGETS as unknown[]).includes(t));
      if (!targets.length) throw new UserError("Pick at least one CI system.");
      const llm = (rec.llm as LLMConfig | undefined) ?? { provider: "none", model: "" };
      return { files: await writeCiFiles(rec.source, targets, { llm, comments: Boolean(rec.inlineDocs && rec.inlineDocs !== "off") }) };
    },
  };

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (!hostAllowed(req.headers.host, port)) return reply(res, 403, "text/plain", "Forbidden");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Referrer-Policy", "no-referrer");

      if (req.method === "GET" && url.pathname === "/") {
        res.setHeader("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'");
        return reply(res, 200, "text/html; charset=utf-8", page);
      }

      // Generated docs: /docs/<docs key>/<project>/<run>/html/index.html (the key is in the path so links inside the site keep working).
      // Their content comes from the documented repository, so they open sandboxed: an opaque origin
      // that can't read this page, call the API or send data anywhere.
      if (req.method === "GET" && url.pathname.startsWith("/docs/")) {
        const [, , t, project, run, ...rest] = url.pathname.split("/");
        if (!safeEqual(t ?? "", docsToken)) return reply(res, 403, "text/plain", "Forbidden");
        res.setHeader("Content-Security-Policy", DOCS_CSP);
        const dir = await knownRunDir(decodeURIComponent(project ?? ""), decodeURIComponent(run ?? ""));
        return serveDoc(res, dir ?? undefined, decodeURIComponent(rest.join("/")));
      }

      if (url.pathname === "/api/events") {
        if (!safeEqual(url.searchParams.get("t") ?? "", token)) return reply(res, 403, "text/plain", "Forbidden");
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
        res.write(`data: ${JSON.stringify(snapshot())}\n\n`);
        clients.add(res);
        const ping = setInterval(() => res.write(": ping\n\n"), 20_000);
        req.on("close", () => { clearInterval(ping); clients.delete(res); });
        return;
      }

      const handler = api[`${req.method} ${url.pathname}`];
      if (!handler) return reply(res, 404, "application/json", JSON.stringify({ error: "Not found" }));
      // A custom header can't be sent cross-site without a CORS preflight, which this server never approves.
      if (!safeEqual(String(req.headers["x-docagent-token"] ?? ""), token)) return reply(res, 403, "application/json", JSON.stringify({ error: "Forbidden" }));
      const body = req.method === "POST" ? await readJson(req) : {};
      const result = await handler(body);
      reply(res, 200, "application/json", JSON.stringify(result ?? {}));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      reply(res, error instanceof UserError ? 400 : 500, "application/json", JSON.stringify({ error: message }));
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as { port: number }).port;

  return {
    url: `http://127.0.0.1:${port}/#${token}`,
    close: () => {
      job.prepared?.engine.pause();
      for (const c of clients) c.end();
      server.close();
    },
  };
}

class UserError extends Error {}

function projectIdOf(run: PreparedRun): string {
  return run.resolved.cloned ? projectId(run.source, run.resolved.branch) : projectId(run.resolved.repoPath);
}

const STATE_ORDER: Record<string, number> = { running: 0, failed: 1, paused: 2, behind: 3, missing: 4, new: 5, current: 6, documented: 6 };

function sortProjects(list: ProjectSummary[]): ProjectSummary[] {
  return [...list].sort((a, b) => (STATE_ORDER[a.state]! - STATE_ORDER[b.state]!) || (b.lastActivity ?? "").localeCompare(a.lastActivity ?? "") || a.name.localeCompare(b.name));
}

/** page.html with its scripts (e.g. setup-flow.js) inlined, so the UI is one response. */
async function loadPage(): Promise<string> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  for (const dir of [here, path.join(here, "ui"), path.join(here, "..", "src", "ui")]) {
    let page: string;
    try { page = await fsp.readFile(path.join(dir, "page.html"), "utf-8"); } catch { continue; /* try the next location */ }
    const parts = [...page.matchAll(/<!--docagent:([\w.-]+\.js)-->/g)];
    for (const [marker, name] of parts) {
      const code = await fsp.readFile(path.join(dir, name!), "utf-8").catch(() => {
        throw new Error(`The DocAgent web page is incomplete in this installation (${name} is missing). Reinstall DocAgent.`);
      });
      page = page.replace(marker, () => `<script>\n${code.replace(/<\/script/gi, "<\\/script")}\n</script>`);
    }
    return page;
  }
  throw new Error("The DocAgent web page is missing from this installation (page.html). Reinstall DocAgent.");
}

function hostAllowed(host: string | undefined, port: number): boolean {
  return host === `127.0.0.1:${port}` || host === `localhost:${port}`;
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function reply(res: http.ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new UserError("Request too large.");
    chunks.push(chunk as Buffer);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString("utf-8")) as Record<string, unknown>; } catch { throw new UserError("Invalid request."); }
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".json": "application/json", ".js": "text/javascript", ".css": "text/css",
  ".md": "text/markdown; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".svg": "image/svg+xml", ".yml": "text/plain; charset=utf-8",
};

async function serveDoc(res: http.ServerResponse, root: string | undefined, rel: string): Promise<void> {
  if (!root) return reply(res, 404, "text/plain", "No docs yet");
  const base = path.resolve(root);
  const file = path.resolve(base, rel || "html/index.html");
  if (file !== base && !file.startsWith(base + path.sep)) return reply(res, 403, "text/plain", "Forbidden");
  try {
    const stat = await fsp.stat(file);
    const target = stat.isDirectory() ? path.join(file, "index.html") : file;
    reply(res, 200, TYPES[path.extname(target)] ?? "application/octet-stream", await fsp.readFile(target));
  } catch {
    reply(res, 404, "text/plain", "Not found");
  }
}

async function outcomeOf(result: EngineResult, run: PreparedRun, progress: ProgressState): Promise<Outcome> {
  const has = (f: string) => run.config.formats.includes(f as never);
  // Never report "Docs updated" for a folder that isn't there.
  if ((result.status === "completed" || result.status === "completed-with-errors") && !fs.existsSync(run.config.outputDir)) {
    const error = `The run finished but its folder ${run.config.outputDir} wasn't created. Check that the folder is writable and try again.`;
    result = { ...result, status: "failed", errors: [{ file: "", pass: 0, error, timestamp: new Date().toISOString() }, ...result.errors] };
  }
  let overview: string | undefined;
  try {
    const graph = JSON.parse(await fsp.readFile(path.join(run.config.outputDir, "knowledge.json"), "utf-8")) as { nodes?: Record<string, { doc?: { summary?: string } }> };
    overview = graph.nodes?.["solution"]?.doc?.summary;
  } catch { /* no overview to show */ }
  return {
    projectId: projectIdOf(run),
    runName: path.basename(run.config.outputDir),
    status: result.status,
    elapsedSeconds: progress.elapsedSeconds,
    answers: progress.answers.done,
    skipped: progress.skipped,
    outputDir: run.config.outputDir,
    overview,
    has: { website: has("html"), assistant: has("agents-md"), markdown: has("markdown"), readme: Boolean(result.readmeDraft) },
    skippedFiles: result.status === "completed-with-errors" ? result.errors.map((e) => e.file).filter(Boolean) : [],
    inline: result.inlineDocs ? {
      mode: result.inlineDocs.mode,
      branch: result.inlineDocs.branch,
      files: result.inlineDocs.filesModified.length,
      skippedChanged: result.inlineDocs.filesSkippedChanged.length,
      skippedReason: result.inlineDocs.skippedReason,
      repoPath: run.resolved.repoPath,
    } : undefined,
    error: result.status === "failed" ? result.errors[0]?.error : undefined,
  };
}

function toLLM(raw: unknown): LLMConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const provider = String(o["provider"] ?? "none");
  if (!["ollama", "bedrock", "anthropic", "openai", "codex", "none"].includes(provider)) throw new UserError("Unknown AI choice.");
  return {
    provider,
    model: String(o["model"] ?? ""),
    region: str(o["region"]),
    baseUrl: str(o["baseUrl"]),
    apiKey: str(o["apiKey"]),
    // Standard env keys only go to their own service, not to a server address typed in here.
    apiKeyEnv: str(o["baseUrl"]) ? undefined : provider === "anthropic" ? "ANTHROPIC_API_KEY" : provider === "openai" ? "OPENAI_API_KEY" : undefined,
  };
}

function str(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

/** Catch a mistyped folder on the first screen instead of after the AI is chosen. */
function checkSource(input: string): string | null {
  const source = normalizeSource(input);
  if (!source) return "Type a folder path or paste a repository link first.";
  if (isRemoteRepo(source)) return null;
  const full = path.resolve(source);
  if (!fs.existsSync(full)) return `There's no folder at ${full}. Check the spelling, or use Browse… to pick it.`;
  if (!fs.statSync(full).isDirectory()) return `${full} is a file. Pick the folder that contains your project.`;
  return null;
}

function hasZenity(): boolean {
  return process.platform === "linux" && (process.env["PATH"] ?? "").split(path.delimiter).some((d) => fs.existsSync(path.join(d, "zenity")));
}

/** The system's own folder picker (browsers can't reveal real paths). */
function pickFolder(prompt: string): Promise<string | null> {
  return new Promise((resolve) => {
    const done = (err: Error | null, stdout: string) => resolve(err ? null : stdout.trim().replace(/\/$/, "") || null);
    if (process.platform === "darwin") {
      execFile("osascript", ["-e", `POSIX path of (choose folder with prompt "${prompt}")`], (e, out) => done(e, out));
    } else if (hasZenity()) {
      execFile("zenity", ["--file-selection", "--directory", `--title=${prompt}`], (e, out) => done(e, out));
    } else {
      resolve(null);
    }
  });
}
