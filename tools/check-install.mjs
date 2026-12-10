#!/usr/bin/env node
// Checks that DocAgent installs and starts the two ways the CI templates and README suggest:
//   1. from a release tarball (`npm pack`, the file attached to each GitHub release)
//   2. from a git URL pinned to a commit (npm runs the `prepare` script, which builds dist/)
// Usage: npm run test:install            (both)
//        npm run test:install -- tarball  (or: git)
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
  const prefix = fs.mkdtempSync(path.join(os.tmpdir(), `docagent-install-${label}-`));
  try {
    console.log(`\n[${label}] npm install -g ${spec}`);
    run(npm, ["install", "-g", "--prefix", prefix, "--no-audit", "--no-fund", "--registry", "https://registry.npmjs.org", spec]);
    const bin = process.platform === "win32" ? path.join(prefix, "docagent.cmd") : path.join(prefix, "bin", "docagent");
    const out = run(bin, ["--version"]);
    if (!out.includes(version)) throw new Error(`[${label}] expected version ${version}, got: ${out}`);
    const help = run(bin, ["ui", "--help"]);
    if (!/ui/.test(help)) throw new Error(`[${label}] "docagent ui --help" printed nothing useful`);
    console.log(`[${label}] ok: docagent ${out}`);
  } finally {
    fs.rmSync(prefix, { recursive: true, force: true });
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

if (which === "all" || which === "git") {
  const commit = run("git", ["rev-parse", "HEAD"], { cwd: root });
  if (run("git", ["status", "--porcelain", "--untracked-files=no"], { cwd: root })) {
    console.warn("[git] note: uncommitted changes are not part of a git install; testing the last commit");
  }
  installAndCheck("git", `git+${pathToFileURL(root).href}#${commit}`);
}
