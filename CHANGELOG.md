# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Security
- **The repository being documented is treated as untrusted input.** Its `.docagent.yml` / `.docagent.json` is read as data only; code config files (`docagent.config.js` …) in a repository are never loaded. Only settings about *what* to document are kept (formats, include/exclude, concurrency, model tuning for the AI you picked). Which AI is used, its address, the key or environment variable, the output folder and file changes (`inlineDocs`) can only come from you: flags, the app, or a file you pass with `--config`. Ignored keys are listed when you run.
- Generated HTML escapes file names in links (percent-encoded and attribute-escaped) and never writes pages outside its folder; diagrams render with Mermaid's strict security level.
- `docagent ui` opens generated docs with their own key and a sandboxing Content-Security-Policy (opaque origin, no network), so a docs page can't read the app, use its key or call its API.
- Cloning a pasted link: the link and branch can no longer be read by git as options, and clones skip submodules and never prompt for a password.

### Fixed
- The browser UI could say "Docs updated" for an older plan when you changed the output folder while the estimate was still running: the docs went to the previous folder. Only the newest plan can be started now, Start names the plan it showed, and a run whose folder wasn't created is reported as failed.
- `totalBudget` now holds with parallel requests: each request reserves its prompt and answer size before it's sent. Tokens of a Claude answer that was all thinking are counted too.

### Changed
- Installing from git works: the `prepare` script builds `dist/`. CI templates and `docagent ci init` recommend the versioned release tarball (or a git URL pinned to a tag), and `--package` refuses unpinned locations. CI installs DocAgent into a private tool folder (`~/.docagent-tool`) instead of `npm install -g`, the same way `npm run test:install` checks it.
- Releases: pushing a `v*` tag on `main` re-runs CI (tests, install checks, gitleaks secret scan, `npm audit`) on that commit and attaches `docagent-<version>.tgz` and `SHA256SUMS` to a GitHub release.
- Simpler setup: three steps (Project → AI → Start) in the browser and in the terminal, instead of six.
- "What would you like?" is one choice between presets — *Docs for people and AI*, *Only for AI assistants*, *Docs + comments in the code* — with everything else under **Customize**.
- Keeping the docs fresh (git hooks, GitHub Actions, other CI) is offered after the first successful run instead of before it.
- Reviewing the current docs is optional: "Check the current docs first" on step 1, or `docagent review` (`assess` still works).
- The browser UI no longer jumps back to the first screen when you start a new project while a long project list is still loading.
- Tests no longer add their throwaway projects to your real project list (`~/.docagent`).
- Remembered choices no longer include the Markdown files that `llms.txt` needs, so a returning user sees the preset they picked.

### Added
- **Any OpenAI-compatible address, as pasted**: the host name alone, a missing `/v1`, or a full `…/chat/completions` URL all work. Well-known services — Google Gemini, Mistral, Groq, OpenRouter, DeepSeek, xAI, Together — are recognised: their usual key variable (e.g. `GEMINI_API_KEY`) is used and the service is listed as ready when it's set, and errors say what's wrong ("Google Gemini needs an API key", "Mistral rejected the API key") instead of "400 Bad Request".
- **Codex as the AI**: "Codex on this computer" (`--ai codex`) runs the installed Codex CLI with its own sign-in and model — ChatGPT, an OpenAI key, or a provider such as Amazon Bedrock.
- `npm run test:e2e`: a browser smoke test of the setup flow.

## [0.3.0] — first public release

- Bottom-up documentation: functions → classes → files → folders → whole solution.
- Outputs: `AGENTS.md`, `llms.txt` / `llms-full.txt`, `knowledge.json` (+ JSON schema), Markdown + MkDocs, static HTML site, README draft.
- Doc comments in the source in each language's native style, on a new git branch or in place.
- Languages: TypeScript, JavaScript, Python, Java, Kotlin, Go, Rust, C, C++, C#.
- AI providers: Ollama and other local OpenAI-compatible servers, Anthropic, OpenAI, Amazon Bedrock.
- Guided setup in the terminal and in a local browser UI; review of existing docs and an AI-written plan.
- Incremental re-runs; pause and resume.
- Keep docs fresh: git hooks, file watcher, `docagent check`, CI templates for GitHub Actions, GitLab, Bitbucket, Azure Pipelines, AWS CodeBuild, Jenkins and CircleCI.
