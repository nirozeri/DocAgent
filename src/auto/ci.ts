import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import type { LLMConfig } from "../models/index.js";
import { VERSION } from "../version.js";

/**
 * CI workflow files that update the docs on every push to the main branch.
 *
 * Every template runs the same steps: install DocAgent from DOCAGENT_PACKAGE
 * (a versioned release tarball, `docagent@<version>` from a registry, or a git
 * URL pinned to a tag — never a guessed or floating name), restore the previous
 * run so only changed code goes to the AI, run DocAgent, and publish the newest
 * run's folder as a build artifact.
 *
 * Existing files are never overwritten. For CI systems that only read one
 * file (GitLab, Bitbucket, CircleCI) and already have one, a separate file is
 * written and the step to include it is printed.
 */

export const CI_TARGETS = {
  github: { title: "GitHub Actions", file: ".github/workflows/docagent.yml" },
  gitlab: { title: "GitLab CI", file: ".gitlab-ci.yml", alt: "ci/docagent.gitlab-ci.yml", include: "Add to .gitlab-ci.yml:  include: { local: ci/docagent.gitlab-ci.yml }" },
  bitbucket: { title: "Bitbucket Pipelines", file: "bitbucket-pipelines.yml", alt: "ci/docagent.bitbucket-pipelines.yml", include: "Copy the `docagent` step from ci/docagent.bitbucket-pipelines.yml into bitbucket-pipelines.yml" },
  azure: { title: "Azure Pipelines", file: "azure-pipelines.docagent.yml" },
  codebuild: { title: "AWS CodeBuild / CodePipeline", file: "buildspec.docagent.yml" },
  jenkins: { title: "Jenkins", file: "Jenkinsfile.docagent" },
  circleci: { title: "CircleCI", file: ".circleci/config.yml", alt: ".circleci/docagent.yml", include: "Copy the `docagent` job and workflow from .circleci/docagent.yml into .circleci/config.yml" },
} as const;

export type CiTarget = keyof typeof CI_TARGETS;
export const ALL_CI_TARGETS = Object.keys(CI_TARGETS) as CiTarget[];

export interface CiOptions {
  llm: Pick<LLMConfig, "provider" | "model" | "region" | "baseUrl">;
  /** Where CI installs DocAgent from. Left as a CI variable when not given. */
  packageSpec?: string;
  branch?: string;
  /** Also add doc comments, pushed as the branch docagent/docs-<branch> for a pull request. */
  comments?: boolean;
}

export interface CiFileResult {
  target: CiTarget;
  file: string;
  status: "written" | "exists";
  note?: string;
}

export async function writeCiFiles(repoPath: string, targets: CiTarget[], opts: CiOptions): Promise<CiFileResult[]> {
  const results: CiFileResult[] = [];
  for (const target of targets) {
    const info = CI_TARGETS[target];
    let file = info.file as string;
    let note: string | undefined;
    if (fs.existsSync(path.join(repoPath, file))) {
      if (!("alt" in info)) { results.push({ target, file, status: "exists", note: "already there — left unchanged" }); continue; }
      file = info.alt;
      note = info.include;
      if (fs.existsSync(path.join(repoPath, file))) { results.push({ target, file, status: "exists", note: "already there — left unchanged" }); continue; }
    }
    const full = path.join(repoPath, file);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, renderCi(target, opts), "utf-8");
    results.push({ target, file, status: "written", note });
  }
  return results;
}

/** What DOCAGENT_PACKAGE should look like, for messages. */
export const PACKAGE_SPEC_HINT = `a release tarball such as https://github.com/<owner>/docagent/releases/download/v${VERSION}/docagent-${VERSION}.tgz, or a git URL pinned to a tag (git+https://github.com/<owner>/docagent.git#v${VERSION})`;

/**
 * Problems with where CI installs DocAgent from, or null. Installs must be reproducible:
 * a git URL needs a tag or commit (git installs build via the package's `prepare` script),
 * and a registry name needs an exact version.
 */
export function packageSpecProblem(spec: string): string | null {
  const s = spec.trim();
  if (!s) return "The package location is empty.";
  if (/\s/.test(s)) return "The package location can't contain spaces.";
  const isGit = /^(git\+|git:|github:|gitlab:|bitbucket:)/.test(s) || /\.git(#|$)/.test(s);
  if (isGit) return /#.+/.test(s) ? null : `Pin the git URL to a release tag, e.g. ${s}#v${VERSION}, so CI installs a reviewed version.`;
  if (/^https?:\/\//.test(s) || s.endsWith(".tgz") || s.startsWith("file:") || s.startsWith(".") || s.startsWith("/")) return null;
  // A registry name: require an exact version (docagent@1.2.3 or @scope/docagent@1.2.3).
  return /^(@[\w.-]+\/)?[\w.-]+@\d+\.\d+\.\d+([-+][\w.-]+)?$/.test(s) ? null : `Use an exact version, e.g. ${s.replace(/@[^@/]*$/, "")}@${VERSION}.`;
}

/** The shell steps every CI system runs. */
export function ciScript(opts: CiOptions): string[] {
  const { llm } = opts;
  const flags = [`--ai ${llm.provider}`];
  if (llm.model) flags.push(`--model ${llm.model}`);
  if (llm.region) flags.push(`--region ${llm.region}`);
  if (llm.baseUrl) flags.push(`--base-url ${llm.baseUrl}`);
  const docsBranch = `docagent/docs-${opts.branch ?? "main"}`;
  if (opts.comments) flags.push(`--inline-docs branch --docs-branch ${docsBranch}`);
  const lines = [
    `: "\${DOCAGENT_PACKAGE:?Set DOCAGENT_PACKAGE to a DocAgent release tarball URL (or a git URL pinned to a tag)}"`,
    // A private tool folder, installed from inside it — the same way tools/check-install.mjs tests it.
    // (Not `npm install -g --prefix`: npm passes the prefix on to the build step of a git install.)
    `(mkdir -p "$HOME/.docagent-tool" && cd "$HOME/.docagent-tool" && echo {} > package.json && npm install --no-audit --no-fund "$DOCAGENT_PACKAGE")`,
    `"$HOME/.docagent-tool/node_modules/.bin/docagent" . --yes --ci ${flags.join(" ")} -o .docagent-ci --keep-runs 3`,
    `rm -rf docagent-docs && mkdir -p docagent-docs && cp -RL .docagent-ci/*/latest/. docagent-docs/`,
  ];
  if (opts.comments) lines.push(`git push --force origin "${docsBranch}" || echo "No doc-comment branch to push"`);
  return lines;
}

function aiEnvNote(llm: CiOptions["llm"]): string {
  switch (llm.provider) {
    case "bedrock": return "AWS credentials with bedrock:InvokeModel (prefer a role / OIDC over long-lived keys)";
    case "anthropic": return "ANTHROPIC_API_KEY as a secret";
    case "openai": return llm.baseUrl ? "the server must be reachable from CI (set OPENAI_API_KEY only if it needs one)" : "OPENAI_API_KEY as a secret";
    case "ollama": return "an Ollama server reachable from CI (set OLLAMA_HOST)";
    case "codex": return "Codex installed and signed in on the CI machine (an API key or Bedrock is simpler in CI)";
    default: return "nothing — no AI is used";
  }
}

export function renderCi(target: CiTarget, opts: CiOptions): string {
  const branch = opts.branch ?? "main";
  const steps = ciScript(opts);
  const pkg = opts.packageSpec ?? "";
  const header = [
    `# DocAgent — updates the docs on every push to ${branch}. Generated by \`docagent ci init\`.`,
    `# Needs: DOCAGENT_PACKAGE${pkg ? " (set below)" : " as a CI variable"}; ${aiEnvNote(opts.llm)}.`,
    ...(pkg ? [] : [`# DOCAGENT_PACKAGE: ${PACKAGE_SPEC_HINT}.`]),
    `# The newest docs are published as the build artifact "docagent-docs".`,
  ];
  const indent = (n: number, lines: string[]) => lines.map((l) => " ".repeat(n) + l).join("\n");

  switch (target) {
    case "github":
      return `${header.join("\n")}
name: DocAgent
on:
  push:
    branches: [${branch}]
  workflow_dispatch:
permissions:
  contents: ${opts.comments ? "write" : "read"}
  id-token: write   # for AWS OIDC; remove if not using Bedrock
jobs:
  docs:
    runs-on: ubuntu-latest
    env:
      DOCAGENT_PACKAGE: ${pkg ? JSON.stringify(pkg) : "${{ vars.DOCAGENT_PACKAGE }}"}
${opts.llm.provider === "anthropic" ? "      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}\n" : ""}${opts.llm.provider === "openai" ? "      OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}\n" : ""}    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0
      - uses: actions/setup-node@v4
        with:
          node-version: 20
${opts.llm.provider === "bedrock" ? `      - uses: aws-actions/configure-aws-credentials@v4
        with:
          role-to-assume: \${{ vars.DOCAGENT_AWS_ROLE_ARN }}
          aws-region: ${opts.llm.region ?? "us-east-1"}
` : ""}      - uses: actions/cache@v4
        with:
          path: .docagent-ci
          key: docagent-\${{ github.ref_name }}-\${{ github.sha }}
          restore-keys: docagent-\${{ github.ref_name }}-
      - name: Update docs
        run: |
${indent(10, steps)}
      - uses: actions/upload-artifact@v4
        with:
          name: docagent-docs
          path: docagent-docs
`;

    case "gitlab":
      return `${header.join("\n")}
docagent:
  image: node:20
  rules:
    - if: '$CI_COMMIT_BRANCH == "${branch}"'
${pkg ? `  variables:\n    DOCAGENT_PACKAGE: ${JSON.stringify(pkg)}\n` : ""}  cache:
    key: docagent-$CI_COMMIT_REF_SLUG
    paths: [.docagent-ci/]
  script:
${indent(4, steps.map((s) => `- ${JSON.stringify(s)}`))}
  artifacts:
    name: docagent-docs
    paths: [docagent-docs/]
`;

    case "bitbucket":
      return `${header.join("\n")}
image: node:20
definitions:
  caches:
    docagent: .docagent-ci
pipelines:
  branches:
    ${branch}:
      - step:
          name: docagent
          caches: [docagent]
          script:
${pkg ? `            - export DOCAGENT_PACKAGE=${JSON.stringify(pkg)}\n` : ""}${indent(12, steps.map((s) => `- ${JSON.stringify(s)}`))}
          artifacts:
            - docagent-docs/**
`;

    case "azure":
      return `${header.join("\n")}
trigger:
  branches:
    include: [${branch}]
pool:
  vmImage: ubuntu-latest
${pkg ? `variables:\n  DOCAGENT_PACKAGE: ${JSON.stringify(pkg)}\n` : ""}steps:
  - checkout: self
    fetchDepth: 0
${opts.comments ? "    persistCredentials: true\n" : ""}  - task: NodeTool@0
    inputs:
      versionSpec: "20.x"
  - task: Cache@2
    inputs:
      key: 'docagent | "$(Build.SourceBranchName)" | "$(Build.SourceVersion)"'
      restoreKeys: 'docagent | "$(Build.SourceBranchName)"'
      path: .docagent-ci
  - script: |
${indent(6, steps)}
    displayName: Update docs
  - publish: docagent-docs
    artifact: docagent-docs
`;

    case "codebuild":
      return `${header.join("\n")}
# Use it from a CodeBuild project (or a CodePipeline build stage) with: buildspec: buildspec.docagent.yml
version: 0.2
${pkg ? `env:\n  variables:\n    DOCAGENT_PACKAGE: ${JSON.stringify(pkg)}\n` : ""}phases:
  install:
    runtime-versions:
      nodejs: 20
  build:
    commands:
${indent(6, steps.map((s) => `- ${JSON.stringify(s)}`))}
cache:
  paths:
    - .docagent-ci/**/*
artifacts:
  name: docagent-docs
  base-directory: docagent-docs
  files:
    - "**/*"
`;

    case "jenkins":
      return `${header.map((h) => h.replace(/^#/, "//")).join("\n")}
// Point a Pipeline job at this file (Script Path: Jenkinsfile.docagent).
pipeline {
  agent { docker { image 'node:20' } }
  triggers { pollSCM('H/5 * * * *') }
${pkg ? `  environment { DOCAGENT_PACKAGE = ${JSON.stringify(pkg)} }\n` : ""}  stages {
    stage('Update docs') {
      when { branch '${branch}' }
      steps {
        sh '''
${indent(10, steps)}
        '''
      }
    }
  }
  post {
    success { archiveArtifacts artifacts: 'docagent-docs/**', fingerprint: true }
  }
}
`;

    case "circleci":
      return `${header.join("\n")}
version: 2.1
jobs:
  docagent:
    docker:
      - image: cimg/node:20.0
${pkg ? `    environment:\n      DOCAGENT_PACKAGE: ${JSON.stringify(pkg)}\n` : ""}    steps:
      - checkout
      - restore_cache:
          keys:
            - docagent-{{ .Branch }}-
      - run:
          name: Update docs
          command: |
${indent(12, steps)}
      - save_cache:
          key: docagent-{{ .Branch }}-{{ .Revision }}
          paths: [.docagent-ci]
      - store_artifacts:
          path: docagent-docs
          destination: docagent-docs
workflows:
  docs:
    jobs:
      - docagent:
          filters:
            branches:
              only: ${branch}
`;
  }
}
