# Contributing to DocAgent

Thanks for helping! Bug reports, ideas, docs fixes and code are all welcome.

## Getting started

```bash
git clone <this repo> && cd docagent
npm install
npm run dev -- .        # run DocAgent from source on this repo
npm run dev -- ui       # the browser UI from source
```

Requirements: Node.js 20+ and git. For a free, local AI install [Ollama](https://ollama.com) — DocAgent can start it and download a model for you.

## Before you open a pull request

```bash
npm run lint    # type-check src and tests
npm test        # unit + integration tests (the AI is mocked — no keys needed)
npm run test:e2e # browser smoke test of the setup flow (needs Google Chrome)
npm run build
```

- Keep changes focused; one topic per PR.
- Add or update tests for behaviour changes.
- Update `README.md` when you change a command, flag or output.
- Add a line to `CHANGELOG.md` under **Unreleased**.

Optional: `npm run test:integration:real` runs against a real AI provider (`TEST_REAL_API=1`, plus the provider's credentials).

## Where things live

```
src/source      local folder or remote git repo
src/discovery   which files to document
src/parsers     syntax trees (ts-morph, tree-sitter) → functions, classes, files
src/knowledge   graph builder, bottom-up summarizer, prompts
src/outputs     AGENTS.md, llms.txt, knowledge.json, markdown, html, README draft
src/inline      doc comments in the source (on a branch or in place)
src/llm         AI providers (Ollama, Anthropic, OpenAI-compatible, Bedrock)
src/auto        git hooks, watcher, CI workflow templates
src/app         shared flow used by the CLI and the UI (review, plan, runs, projects)
src/cli         terminal wizard and commands
src/ui          local browser UI (server + single page)
```

### Common contributions

- **A new language** — add a tree-sitter grammar mapping in `src/parsers/tree-sitter.ts` (or a fallback in `src/parsers/regex.ts`) and the doc-comment style in `src/inline/render.ts`. Add fixtures under `tests/fixtures`.
- **A new hosted service with an OpenAI-compatible API** (Gemini, Mistral, …) — one entry in `KNOWN_SERVICES` in `src/llm/services.ts`.
- **A new AI provider** — implement it in `src/llm/index.ts` and add an entry to `PROVIDER_CATALOG` in `src/app/ai.ts` so the setup screens can find it.
- **A new output format** — add a writer in `src/outputs/` and register it in `src/outputs/index.ts`.
- **A new CI system** — add a template in `src/auto/ci.ts`.

## Reporting bugs

Open an issue with: what you ran, what you expected, what happened, your OS / Node version, the AI provider and model, and the output of `docagent --version`. Please never paste API keys or private code.

## Security issues

Please don't open public issues for vulnerabilities — see [SECURITY.md](SECURITY.md).

## Code of conduct

This project follows the [Contributor Covenant](CODE_OF_CONDUCT.md).

By contributing you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
