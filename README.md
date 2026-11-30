# DocAgent

DocAgent reads a codebase and builds **multi-level documentation designed for AI assistants** (and people), so an AI doesn't have to re-read the same code over and over.

It documents bottom-up — each level is written from the finished docs of the level below:

```
functions & methods  →  classes  →  files  →  folders (modules)  →  the whole solution
```

and saves the result in standard formats: `AGENTS.md`, `llms.txt`, a JSON knowledge graph, Markdown/MkDocs, an HTML site — and optionally as native doc comments in your source code, either on a new git branch or written straight into your files.

## Quick start

```bash
npm install
npm run build
npm link                    # makes the `docagent` command available

docagent ui                 # in your browser
docagent                    # or in the terminal
```

Both ask the same five things, each with a sensible default — after a quick review of the docs you already have:

1. **Which project** — a folder on your computer or a GitHub/GitLab link (it's downloaded automatically).

   **Review** — before anything is configured, DocAgent looks at the documentation that's already there: doc-comment coverage (overall, public API, weakest folders; tests not counted), short comments and undescribed parameters, the README (length, install/usage and overview sections), AI-assistant files (`AGENTS.md`, `CLAUDE.md`, Copilot/Cursor rules, `llms.txt`), a docs folder, and how many commits the README is behind. You get a score per area, what needs work, and an ordered plan — DocAgent's steps (and what you'd do yourself afterwards). No AI is used for the review.

   **Plan** — "Create a plan to fix" has the AI you pick write a plan for this project from the review's facts: why each step matters here, what to do first (Now / Next / Later), concrete actions naming the folders, functions and README sections involved, and the manual steps worth doing yourself (with rough effort). DocAgent's own steps are fixed — the AI explains and orders them but can't add or change what DocAgent does — so ticking them simply fills in the next questions. Without an AI (or if its answer can't be used) you get DocAgent's standard plan. Also available on its own: `docagent assess [path]` (review only) and `docagent assess --plan [--ai …]` (`--json` for scripts).
2. **Who writes the explanations** — under **Ready to use**, DocAgent lists what it found: AI apps running on your computer (Ollama, LM Studio, Jan, vLLM, llama.cpp) and accounts you're already signed in to (AWS, or an `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`). **Configure other providers** covers the rest: an Anthropic or OpenAI API key, or any OpenAI-compatible server address. DocAgent can start Ollama and download a model for you, lists the models you can use, and tests the connection before anything starts. New providers are added in `PROVIDER_CATALOG` (`src/app/ai.ts`).
3. **Which doc files, and where** — docs for AI assistants, a website, Markdown files, and/or a **README draft**, and the folder to save them in.
4. **Comments in the code** — only new doc files (your code isn't changed), doc comments on a new git branch, or doc comments written straight into your files.
5. **Keep them up to date** — after every commit, while you work, both, or only when you run DocAgent; optionally also in CI.

It then shows the plan — project size, which AI, **how long it will take** and what you'll get — and waits for you to press Start. While it runs you see each level being built, what the AI is working on and the time left. You can pause at any time (Ctrl+C in the terminal, or the Pause button); your progress is saved and the next run continues where it stopped. Your choices and the AI's measured speed are remembered for next time (API keys never are).

The browser version runs on your computer only (`127.0.0.1`) and is protected by a one-time key in the link it opens.

## Without questions

```bash
# Local folder, local AI
docagent ./my-repo --ai ollama --model qwen2.5-coder:7b --yes

# Remote repo, Claude, AI-ready formats only
export ANTHROPIC_API_KEY=...
docagent https://github.com/org/repo.git --branch main --ai anthropic --formats ai --yes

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

`docagent ci init` writes workflow files for **GitHub Actions, GitLab CI, Bitbucket Pipelines, Azure Pipelines, AWS CodeBuild / CodePipeline, Jenkins and CircleCI** (`--target github gitlab …`; default all). Each one runs on pushes to `main`, caches the previous run so only changed code goes to the AI, and publishes the newest docs as the artifact `docagent-docs`. Existing files are never overwritten. CI installs DocAgent from `DOCAGENT_PACKAGE` (a git URL, tarball or private registry package — set it in your CI, or pass `--package`), never from a guessed public npm name.

## Re-runs are incremental

Every node has a content hash that includes its children. On the next run, anything whose code hasn't changed is reused from `knowledge.json` — only changed functions and the levels above them are sent to the AI. If a run is interrupted (Ctrl-C, AI outage), just run it again: it continues where it stopped. Use `--fresh` to regenerate everything.

## Supported languages

TypeScript, JavaScript, Python, Java, Kotlin, Go, Rust, C, C++, C# — parsed with real syntax trees (ts-morph and tree-sitter).

## Configuration

Optional `.docagent.yml` in the repo (command-line flags take precedence):

```yaml
llm:
  provider: anthropic        # ollama | anthropic | openai | bedrock
  model: claude-sonnet-5-5
  apiKeyEnv: ANTHROPIC_API_KEY   # name of the env var holding the key — never put the key itself here
  maxTokens: 1024
  temperature: 0.3
  totalBudget: 500000        # optional token cap for the run
formats: [knowledge, llms-txt, agents-md, markdown, html]
exclude: ["**/generated/**"]
concurrency: 5
```

| Provider | Credentials |
|---|---|
| `ollama` | none — install from [ollama.com](https://ollama.com), `ollama pull qwen2.5-coder:7b` |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `openai` | `OPENAI_API_KEY` (not needed for local servers via `baseUrl`) |
| `bedrock` | your normal AWS credentials (`aws configure`, SSO, or env vars) |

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
