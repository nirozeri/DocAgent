#!/usr/bin/env node
// Checks that DocAgent installs and starts the two ways the CI templates and README suggest:
//   1. from a release tarball (`npm pack`, the file attached to each GitHub release)
//   2. from a git URL pinned to a commit (npm runs the `prepare` script, which builds dist/)
// Usage: npm run test:install            (both)
//        npm run test:install -- tarball  (or: git, also spelled "commit")
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8")).version;
const which = process.argv[2] ?? "all";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { encoding: "utf-8", stdio: ["ignore", "pipe", "inherit"], ...opts }).trim();

function installAndCheck(label, spec) {
  // A throwaway project, installed into from inside it (cwd). Don't use --prefix here: npm hands
  // it to the nested install a git dependency runs for `prepare`, whose devDependencies then
  // land in the wrong place.
  const project = fs.mkdtempSync(path.join(os.tmpdir(), `docagent-install-${label}-`));
  try {
    fs.writeFileSync(path.join(project, "package.json"), JSON.stringify({ name: "install-check", version: "1.0.0", private: true }));
    console.log(`\n[${label}] npm install ${spec}`);
    // As an env var, the registry also reaches the npm install that a git install runs inside its clone.
    run(npm, ["install", "--no-audit", "--no-fund", spec], { cwd: project, env: { ...process.env, npm_config_registry: "https://registry.npmjs.org/" } });
    const bin = path.join(project, "node_modules", ".bin", process.platform === "win32" ? "docagent.cmd" : "docagent");
    const out = run(bin, ["--version"]);
    if (!out.includes(version)) throw new Error(`[${label}] expected version ${version}, got: ${out}`);
    const help = run(bin, ["ui", "--help"]);
    if (!/ui/.test(help)) throw new Error(`[${label}] "docagent ui --help" printed nothing useful`);
    console.log(`[${label}] ok: docagent ${out}`);
  } finally {
    fs.rmSync(project, { recursive: true, force: true });
  }
}

if (which === "all" || which === "tarball") {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "docagent-pack-"));
  const file = run(npm, ["pack", "--silent", "--pack-destination", dest], { cwd: root }).split("\n").pop();
  const tarball = path.join(dest, file);
  const listing = run("tar", ["-tzf", tarball]);
  for (const required of ["package/dist/index.js", "package/dist/page.html", "package/dist/setup-flow.js","package/LICENSE", "package/README.md"]) {
    if (!listing.split("\n").includes(required)) throw new Error(`tarball is missing ${required}`);
  }
  installAndCheck("tarball", tarball);
  fs.rmSync(dest, { recursive: true, force: true });
}

if (which === "all" || which === "git" || which === "commit") {
  const commit = run("git", ["rev-parse", "HEAD"], { cwd: root });
  if (run("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root })) {
    console.warn("[git] note: uncommitted changes are not part of a git install; testing the last commit");
  }
  installAndCheck("git", `git+${pathToFileURL(root).href}#${commit}`);
}
