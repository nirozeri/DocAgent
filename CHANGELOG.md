# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] — first public release

- Bottom-up documentation: functions → classes → files → folders → whole solution.
- Outputs: `AGENTS.md`, `llms.txt` / `llms-full.txt`, `knowledge.json` (+ JSON schema), Markdown + MkDocs, static HTML site, README draft.
- Doc comments in the source in each language's native style, on a new git branch or in place.
- Languages: TypeScript, JavaScript, Python, Java, Kotlin, Go, Rust, C, C++, C#.
- AI providers: Ollama and other local OpenAI-compatible servers, Anthropic, OpenAI, Amazon Bedrock.
- Guided setup in the terminal and in a local browser UI; review of existing docs and an AI-written plan.
- Incremental re-runs; pause and resume.
- Keep docs fresh: git hooks, file watcher, `docagent check`, CI templates for GitHub Actions, GitLab, Bitbucket, Azure Pipelines, AWS CodeBuild, Jenkins and CircleCI.
