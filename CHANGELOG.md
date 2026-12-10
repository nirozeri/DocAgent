# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Changed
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
