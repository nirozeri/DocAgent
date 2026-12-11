# DocAgent

DocAgent turns a codebase into layered documentation for coding agents and people, from individual functions to the whole project.

Hook DocAgent into your CI/CD pipeline to generate documentation automatically on every push to the branch you configure. Enable local Git hooks for updates after each commit, or use the browser UI or CLI to run DocAgent on demand.

**Contents**

- [Quick start](#quick-start)
- [CI/CD automation](#automate-docs-in-cicd)
- [Outputs](#what-you-get)
- [How it works](#how-it-works)
- [Guides](#guides-and-project-links)

![DocAgent's browser dashboard shows generated docs, run history, and automation settings](docs/screenshots/browser-results.png)

## Quick start

You’ll need Node.js 20+ and Git. Install from source:

```bash
git clone https://github.com/nirozeri/DocAgent.git
cd DocAgent
npm ci
npm link
```

| Browser UI | CLI |
| --- | --- |
| Run `docagent ui` to choose a repo, provider, and output formats. | Run `docagent` for guided setup or try the command below. |

```bash
docagent /path/to/your/repo --ai none --formats ai --yes
```

This generates `AGENTS.md` and `llms.txt` without model credentials.

## Automate docs in CI/CD

From the repository you want to document, generate a GitHub Actions workflow:

```bash
docagent ci init --target github --ai none
```

Set the `DOCAGENT_PACKAGE` Actions variable to a versioned DocAgent release tarball URL or a Git URL pinned to a tag or commit that the runner can access. Commit the generated `.github/workflows/docagent.yml`. On pushes to `main`, the workflow reuses cached docs where possible and uploads the latest output as the `docagent-docs` artifact.

The [automation guide](docs/automation.md) covers provider credentials, other CI platforms, Git hooks, and local file watching.

## What you get

| For | Outputs |
| --- | --- |
| Coding agents | `AGENTS.md` for project guidance and `llms.txt` for a docs index |
| People | Markdown, a static docs site, and optional source comments |
| Tools | A JSON knowledge graph with source references |

See the [output reference](docs/usage.md#what-you-get) for formats and file locations.

## How it works

![Documentation is built from functions and methods up through classes, files, folders, and the whole project](docs/documentation-pipeline.svg)

Coding agents can start with the docs and open source files as needed, which can reduce the code they send as model context. When DocAgent runs again, it reuses documentation for unchanged code, reducing its own model calls.

## Guides and project links

- [Usage, examples, and supported languages](docs/usage.md)
- [Configuration and AI providers](docs/configuration.md), including OpenAI, Anthropic, and local models
- [CI/CD and local automation](docs/automation.md)
- [Issues](../../issues) · [Contributing](CONTRIBUTING.md) · [Security reporting](SECURITY.md) · [Apache 2.0 license](LICENSE)
