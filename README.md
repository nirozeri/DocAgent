# DocAgent

DocAgent reads a codebase and builds **multi-level documentation designed for AI assistants** (and people), so an AI doesn't have to re-read the same code over and over.

## How it works

After scanning the source, DocAgent starts with functions and methods. Each pass uses the documentation already generated to build class, file, folder, and finally project documentation.

```mermaid
flowchart LR
    symbols["Functions & methods<br/>Summarize behavior"]
    classes["Classes<br/>Combine method summaries"]
    files["Files<br/>Explain each file's role"]
    folders["Folders<br/>Group related files"]
    project["Project overview<br/>Describe the architecture"]

    symbols --> classes --> files --> folders --> project

    classDef pass fill:#FFF3E9,stroke:#B96B42,color:#42271C
    classDef result fill:#E8F4ED,stroke:#487C61,color:#183D2B
    class symbols,classes,files,folders pass
    class project result
```

DocAgent saves the result in standard formats: `AGENTS.md`, `llms.txt`, a JSON knowledge graph, Markdown/MkDocs, an HTML site — and optionally as native doc comments in your source code, either on a new git branch or written straight into your files.

## Browser UI and CLI

Use `docagent ui` to choose a project, pick an AI provider, and browse the generated docs. Run `docagent` for guided setup in the terminal, or pass options directly for scripts and CI.

```bash
docagent ./my-project --ai none --formats ai --yes
```

This CLI example generates `AGENTS.md` and `llms.txt` without model credentials.

![DocAgent project dashboard with generated docs, run history, and automatic update controls](docs/screenshots/browser-results.png)

## Quick start

```bash
npm install
npm run build
npm link                    # makes the `docagent` command available

docagent ui                 # in your browser
docagent                    # or in the terminal
```

Both ask three things, each with a sensible default:

1. **Which project** — a folder on your computer or a GitHub/GitLab link (it's downloaded automatically).
2. **Which AI** — DocAgent lists what's **ready to use**: AI apps running on your computer (Ollama, LM Studio, Jan, vLLM, llama.cpp) and accounts you're already signed in to (AWS, or an `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`). **Set up another** covers the rest: an Anthropic or OpenAI API key, or any OpenAI-compatible server. DocAgent can start Ollama and download a model for you, and tests the connection before anything starts. New providers are added in `PROVIDER_CATALOG` (`src/app/ai.ts`).
3. **What you'd like** — pick one:
   - **Docs for people and AI** (recommended) — `AGENTS.md`, `llms.txt` and a website. Your code isn't changed.
   - **Only for AI assistants** — `AGENTS.md` and `llms.txt`.
   - **Docs + comments in the code** — also a doc comment on every function and class, on a new git branch.
   - **Customize** — Markdown, a README draft, comments written straight into your files, another output folder.

![DocAgent browser wizard with documentation presets and a run preview](docs/screenshots/browser-setup.png)

Next to these choices DocAgent shows what it found: project size, which AI, **how long it will take** and where the docs go. It waits for you to press Start. While it runs you see each level being built, what the AI is working on and the time left. You can pause at any time (Ctrl+C in the terminal, or the Pause button); your progress is saved and the next run continues where it stopped. Your choices and the AI's measured speed are remembered for next time (API keys never are).

When the first run is done, DocAgent offers to **keep the docs fresh** — after every commit (git hooks), in GitHub Actions, or not now. See [Keeping docs up to date](#keeping-docs-up-to-date).

**Check the current docs first (optional)** — "Check the current docs first" on the first screen, or `docagent review [path]`, scores what's already there without any AI: doc-comment coverage (overall, public API, weakest folders; tests not counted), short comments and undescribed parameters, the README (length, install/usage and overview sections), AI-assistant files (`AGENTS.md`, `CLAUDE.md`, Copilot/Cursor rules, `llms.txt`), a docs folder, and how many commits the README is behind. "Create a plan to fix" then has the AI you pick write a plan for this project from those facts — what to do Now / Next / Later, naming the folders, functions and README sections involved, and the steps worth doing yourself. DocAgent's own steps are fixed (the AI explains and orders them but can't change what DocAgent does), and "Use this plan" fills in the choices for you. `docagent review --plan [--ai …]` does the same in the terminal (`--json` for scripts).

The browser version runs on your computer only (`127.0.0.1`) and is protected by a one-time key in the link it opens.

## Without questions

```bash
# Local folder, local AI
docagent ./my-repo --ai ollama --model qwen2.5-coder:7b --yes

# Remote repo, Claude, AI-ready formats only
export ANTHROPIC_API_KEY=...
docagent https://github.com/org/repo.git --branch main --ai anthropic --formats ai --yes

# Codex, with whatever model and sign-in it's set up with
docagent . --ai codex --yes

# Gemini (or Mistral, Groq, OpenRouter, … — any OpenAI-compatible service)
export GEMINI_API_KEY=...
docagent . --ai openai --base-url generativelanguage.googleapis.com --model gemini-2.5-flash --yes

# LM Studio / vLLM (OpenAI-compatible)
docagent . --ai openai --base-url http://localhost:1234/v1 --model qwen2.5-coder --yes

# Also add doc comments to the code (new git branch, your working tree is untouched)
docagent . --ai bedrock --region us-east-1 --inline-docs --yes

# ...or write them straight into your files (nothing is committed)
docagent . --ai bedrock --inline-docs direct --yes

# CI: plain, line-by-line progress
docagent . --ai bedrock --model global.anthropic.claude-sonnet-5-5 --ci
```

Run `docagent --help` for all options.

## What you get

Docs are saved in `~/DocAgent` by default. Pick another folder on the setup screen or with `-o`. Every run gets its own folder, so runs are easy to trace and compare:

```
~/DocAgent/
└─ my-repo/
   ├─ latest → 2026-10-25_214730_main-a1b2c3d_claude-sonnet-5-5
   ├─ 2026-10-24_093012_main-9f8e7d6_qwen2.5-coder-7b/
   └─ 2026-10-25_214730_main-a1b2c3d_claude-sonnet-5-5/
      ├─ run.json      what was documented (source, branch, commit), with which AI, when, and how it ended
      ├─ AGENTS.md, llms.txt, knowledge.json, …
```

The name is `<date>_<time>_<branch>-<commit>_<AI model>`. A paused or interrupted run is continued in its own folder; a new run reuses the newest run's docs for code that hasn't changed. Each run folder contains:

| File | For | What it is |
|---|---|---|
| `AGENTS.md` | coding agents (Claude Code, Codex, Cursor, …) | Project overview, architecture, directory map, entry points, how to build/run — per the [agents.md](https://agents.md) convention |
| `llms.txt` | LLMs | Index of the docs per [llmstxt.org](https://llmstxt.org) |
| `llms-full.txt` | LLMs | The whole hierarchy in one dense file — load it once and the AI knows the codebase |
| `knowledge.json` (+ `knowledge.schema.json`) | tools & agents | The full knowledge graph: every node with summary, details, params, returns, side effects, `file:line` source references, call graph (`calls`/`calledBy`) and dependencies |
| `markdown/` + `mkdocs.yml` | people | Browsable docs mirroring the hierarchy; `mkdocs serve` to view as a site |
| `html/` | people | Static website — open `html/index.html` |
| `README.draft.md` | people | Opt-in (`-f readme`, or picked by the plan): a README written from the docs and your existing README — what it is, how to run it (only commands found in the project), structure, where the docs are, `TODO:` where facts are missing. Edit and save it into the project from `docagent ui` (“Edit”), or copy it yourself; your README is never changed otherwise. |

With **doc comments in the code** enabled, each function, method and class gets TSDoc/JSDoc, Python docstrings, Javadoc, KDoc, Go doc comments, Rust `///`, C# XML docs or Doxygen — in each language's native style — and `AGENTS.md` and `docs/ai/llms-full.txt` are added to the project. Existing doc comments are never changed. You choose where they go:

- **New git branch** (`--inline-docs` or `--inline-docs branch`) — committed on `docagent/docs-<date>`; your working tree and current branch aren't touched. Files with uncommitted changes are skipped. Review with `git log -p <branch>`, publish with `git push origin <branch>`.
- **Straight into your files** (`--inline-docs direct`) — nothing is committed; review with `git diff`, undo with `git checkout`. Works without git too. Files that changed while DocAgent was running are skipped.

## Keeping docs up to date

Docs shouldn't lag behind the code, so DocAgent can update them on its own. Only changed code goes to the AI each time.

```bash
docagent auto on                 # after every commit, pull and rebase (git hooks)
docagent auto on --on save       # while you work: 30s after you stop changing files
docagent auto on --on commit save
docagent auto off                # remove the hooks / stop the watcher (your docs stay)
docagent watch                   # the watcher in the foreground
docagent status                  # up to date? what's on, last runs, the log
docagent check                   # exit 1 when the docs are behind (CI, pre-push)
docagent ci init                 # CI workflow files (see below)
```

- **After commits:** DocAgent adds a clearly marked block to `post-commit`, `post-merge` and `post-rewrite`. The block starts DocAgent in the background, so commits are never slowed down or blocked. Existing hooks keep working. A `core.hooksPath` set by the repo (e.g. Husky) is used. One set globally or system-wide (e.g. by a security or secret-scanning tool) is never changed; the hooks go in `.git/hooks` instead, which such tools usually run as well. Each commit gets its own run folder. DocAgent's own commits and the middle of a rebase or merge are skipped, and the same commit is never documented twice. With `--comments`, doc comments go on one rolling branch per working branch (`docagent/docs-main`), with a new commit on top of yours each time.
- **While you work:** one `working/` folder next to the dated runs is kept current. The watcher never edits your code.
- **Safety:** only one run at a time per project. A trigger that arrives during a run is queued once. Automatic runs use the AI without asking questions (signed-in AWS, an API key in an env var, or a local AI); pasted keys are never saved, so they can't be used. Failures appear in `docagent status` and as a desktop notification. The newest 20 dated runs are kept (`--keep-runs`).
- **Settings** are stored per clone in `.git/docagent/auto.json` (never committed, never contains keys), together with `auto.log`.

### In CI

`docagent ci init` writes workflow files for **GitHub Actions, GitLab CI, Bitbucket Pipelines, Azure Pipelines, AWS CodeBuild / CodePipeline, Jenkins and CircleCI** (`--target github gitlab …`; default all). Each one runs on pushes to `main`, caches the previous run so only changed code goes to the AI, and publishes the newest docs as the artifact `docagent-docs`. Existing files are never overwritten. CI installs DocAgent from `DOCAGENT_PACKAGE` (set it in your CI, or pass `--package`), never from a guessed or floating name. Use the versioned tarball attached to each [GitHub release](../../releases) (`https://github.com/<owner>/docagent/releases/download/v0.3.0/docagent-0.3.0.tgz`), or a git URL pinned to a tag (`git+https://github.com/<owner>/docagent.git#v0.3.0`; npm builds it on install). `--package` refuses unpinned git URLs and registry names without an exact version.

## Re-runs are incremental

Every node has a content hash that includes its children. On the next run, anything whose code hasn't changed is reused from `knowledge.json` — only changed functions and the levels above them are sent to the AI. If a run is interrupted (Ctrl-C, AI outage), just run it again: it continues where it stopped. Use `--fresh` to regenerate everything.

## Supported languages

TypeScript, JavaScript, Python, Java, Kotlin, Go, Rust, C, C++, C# — parsed with real syntax trees (ts-morph and tree-sitter).

## Configuration

Optional `.docagent.yml` (or `.docagent.json`) in the repo (command-line flags take precedence):

```yaml
formats: [knowledge, llms-txt, agents-md, markdown, html]
exclude: ["**/generated/**"]
concurrency: 5
llm:                         # tuning, used only when you pick this AI
  provider: anthropic        # which AI the tuning is for: ollama | anthropic | openai | bedrock | codex
  model: claude-sonnet-5-5
  maxTokens: 1024
  temperature: 0.3
  totalBudget: 500000        # approximate token cap for the run (see below)
```

**A repository's config is untrusted input.** DocAgent documents other people's code (a pasted link is cloned and read), so the repo's own file is read as data only, never run: `docagent.config.js` and friends are not loaded. It may only set the keys above. It can't choose which AI your code goes to, its address (`baseUrl`, `host`, `region`), which key or environment variable is used (`apiKey`, `apiKeyEnv`), the output folder, or whether DocAgent changes files (`inlineDocs`). Anything else is ignored, and you're told so. Pick those yourself: with flags (`--ai`, `--model`, `--base-url`, `--region`, `-o`, `--inline-docs`), in the app, or in a config file you pass explicitly with `--config <file>`. That file is yours, so it is trusted in full.

`totalBudget` is a soft cap: each request reserves its prompt (estimated at 4 characters per token) plus `maxTokens` before it's sent, and a request that wouldn't fit is skipped. Real use can differ from the estimate by a little, and a Claude model that uses its whole answer budget thinking gets one longer retry.

| Provider | Credentials |
|---|---|
| `ollama` | none — install from [ollama.com](https://ollama.com), `ollama pull qwen2.5-coder:7b` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` (not needed for local servers via `baseUrl`) |
| `openai` + `baseUrl` | any OpenAI-compatible service or gateway. Gemini, Mistral, Groq, OpenRouter, DeepSeek, xAI and Together are recognised — paste just the host name, and their usual key variable (`GEMINI_API_KEY`, `MISTRAL_API_KEY`, …) is used |
| `bedrock` | your normal AWS credentials (`aws configure`, SSO, or env vars) |
| `codex` | none — uses the [Codex](https://github.com/openai/codex) CLI installed on your computer, with its own sign-in and model (`model: default`, or any model Codex accepts). Slower: every request runs `codex exec` (read-only, in an empty folder) |

Cloned repos and remembered settings live in `~/.docagent` (override with `DOCAGENT_HOME`).

## Development

```bash
npm test             # unit + integration tests (mocked AI)
npm run lint         # type-check
npm run dev -- .     # run from source
npm run test:integration:real   # against a real provider (TEST_REAL_API=1)
```

Architecture: `src/source` (local/remote repo) → `src/discovery` → `src/parsers` → `src/knowledge` (graph builder, bottom-up summarizer, prompts) → `src/outputs` (formats) and `src/inline` (doc comments, on a git branch or in place). `src/llm` holds the providers; `src/cli` the guided setup.


## Contributing

Issues and pull requests are welcome — see [CONTRIBUTING.md](CONTRIBUTING.md). Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[Apache License 2.0](LICENSE)
