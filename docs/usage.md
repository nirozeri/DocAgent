# Using DocAgent

See the [quick start](../README.md#quick-start) for installation.

## Guided setup

Run `docagent ui` in the browser or `docagent` in the terminal.

1. **Which project** — a folder on your computer or a GitHub/GitLab link (it's downloaded automatically).
2. **Which AI** — DocAgent lists what's **ready to use**: AI apps running on your computer (Ollama, LM Studio, Jan, vLLM, llama.cpp) and accounts you're already signed in to (AWS, or an `OPENAI_API_KEY` / `ANTHROPIC_API_KEY`). **Set up another** covers the rest: an OpenAI or Anthropic API key, or any OpenAI-compatible server. DocAgent can start Ollama and download a model for you, and tests the connection before anything starts.
3. **What you'd like** — pick one:
   - **Docs for people and AI** (recommended) — `AGENTS.md`, `llms.txt` and a website. Your code isn't changed.
   - **Only for AI assistants** — `AGENTS.md` and `llms.txt`.
   - **Docs + comments in the code** — also a doc comment on every function and class, on a new git branch.
   - **Customize** — Markdown, a README draft, comments written straight into your files, another output folder.

![DocAgent browser wizard with documentation presets and a run preview](screenshots/browser-setup.png)

Next to these choices DocAgent shows what it found: project size, which AI, **how long it will take** and where the docs go. It waits for you to press Start. While it runs you see each level being built, what the AI is working on and the time left. You can pause at any time (Ctrl+C in the terminal, or the Pause button); your progress is saved and the next run continues where it stopped. Your choices and the AI's measured speed are remembered for next time (API keys never are).

When the first run is done, DocAgent offers to **keep the docs fresh** — after every commit (git hooks), in GitHub Actions, or not now. See [local automation and CI/CD](automation.md).

**Check the current docs first (optional)** — "Check the current docs first" on the first screen, or `docagent review [path]`, scores what's already there without any AI: doc-comment coverage (overall, public API, weakest folders; tests not counted), short comments and undescribed parameters, the README (length, install/usage and overview sections), AI-assistant files (`AGENTS.md`, `CLAUDE.md`, Copilot/Cursor rules, `llms.txt`), a docs folder, and how many commits the README is behind. "Create a plan to fix" then has the AI you pick write a plan for this project from those facts — what to do Now / Next / Later, naming the folders, functions and README sections involved, and the steps worth doing yourself. DocAgent's own steps are fixed (the AI explains and orders them but can't change what DocAgent does), and "Use this plan" fills in the choices for you. `docagent review --plan [--ai …]` does the same in the terminal (`--json` for scripts).

The browser version runs on your computer only (`127.0.0.1`) and is protected by a one-time key in the link it opens.

## CLI examples

```bash
# Local folder, local AI
docagent ./my-repo --ai ollama --model qwen2.5-coder:7b --yes

# Codex, with whatever model and sign-in it's set up with
docagent . --ai codex --yes

# Gemini (or Mistral, Groq, OpenRouter, … — any OpenAI-compatible service)
export GEMINI_API_KEY=...
docagent . --ai openai --base-url generativelanguage.googleapis.com --model gemini-2.5-flash --yes

# LM Studio / vLLM (OpenAI-compatible)
docagent . --ai openai --base-url http://localhost:1234/v1 --model qwen2.5-coder --yes

# Remote repo, Claude, AI-ready formats only
export ANTHROPIC_API_KEY=...
docagent https://github.com/org/repo.git --branch main --ai anthropic --formats ai --yes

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
| `llms-full.txt` | LLMs | The whole hierarchy in one dense file for assistants that need the full documentation |
| `knowledge.json` (+ `knowledge.schema.json`) | tools & agents | The full knowledge graph: every node with summary, details, params, returns, side effects, `file:line` source references, call graph (`calls`/`calledBy`) and dependencies |
| `markdown/` + `mkdocs.yml` | people | Browsable docs mirroring the hierarchy; `mkdocs serve` to view as a site |
| `html/` | people | Static website — open `html/index.html` |
| `README.draft.md` | people | Opt-in (`-f readme`, or picked by the plan): a README written from the docs and your existing README — what it is, how to run it (only commands found in the project), structure, where the docs are, `TODO:` where facts are missing. Edit and save it into the project from `docagent ui` (“Edit”), or copy it yourself; your README is never changed otherwise. |

With **doc comments in the code** enabled, each function, method and class gets TSDoc/JSDoc, Python docstrings, Javadoc, KDoc, Go doc comments, Rust `///`, C# XML docs or Doxygen — in each language's native style — and `AGENTS.md` and `docs/ai/llms-full.txt` are added to the project. Existing doc comments are never changed. You choose where they go:

- **New git branch** (`--inline-docs` or `--inline-docs branch`) — committed on `docagent/docs-<date>`; your working tree and current branch aren't touched. Files with uncommitted changes are skipped. Review with `git log -p <branch>`, publish with `git push origin <branch>`.
- **Straight into your files** (`--inline-docs direct`) — nothing is committed; review with `git diff`, undo with `git checkout`. Works without git too. Files that changed while DocAgent was running are skipped.

## Incremental runs

Every node has a content hash that includes its children. On the next run, anything whose code hasn't changed is reused from `knowledge.json` — only changed functions and the levels above them are sent to the AI. If a run is interrupted (Ctrl-C, AI outage), just run it again: it continues where it stopped. Use `--fresh` to regenerate everything.

## Supported languages

TypeScript, JavaScript, Python, Java, Kotlin, Go, Rust, C, C++, C# — parsed with real syntax trees (ts-morph and tree-sitter).
