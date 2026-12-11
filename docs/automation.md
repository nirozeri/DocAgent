# Automating documentation

## CI/CD

Use CI to generate documentation after every push to a branch and make the result available as a build artifact.

### GitHub Actions

From the repository you want to document:

```bash
docagent ci init --target github --ai none
```

1. In the target repository's Actions settings, create a repository variable named `DOCAGENT_PACKAGE`. Use a versioned tarball from [DocAgent releases](../../../releases) or a Git URL pinned to a tag or commit that your runner can access. You can also pass the package with `--package <spec>` when generating the workflow.
2. Commit `.github/workflows/docagent.yml` and push to `main`, or run the workflow manually from the Actions tab. Use `--branch <name>` when generating the workflow to watch a different branch.
3. Open the workflow run and download the `docagent-docs` artifact. The workflow caches the previous output so DocAgent can reuse docs for unchanged code.

The example generates documentation without model credentials. For AI summaries, generate the workflow with `--ai openai --model <model>` and set `OPENAI_API_KEY` as an Actions secret. For Anthropic, use `--ai anthropic --model <model>` and the `ANTHROPIC_API_KEY` secret. For Bedrock, use `--ai bedrock --region <region> --model <model>` and configure an AWS role for GitHub OIDC via the `DOCAGENT_AWS_ROLE_ARN` Actions variable. See [AI providers](configuration.md#providers) for provider details.

### Other CI platforms

`docagent ci init` also supports GitLab CI (`gitlab`), Bitbucket Pipelines (`bitbucket`), Azure Pipelines (`azure`), AWS CodeBuild / CodePipeline (`codebuild`), Jenkins (`jenkins`), and CircleCI (`circleci`). Pass the platforms you use to `--target`. The generator skips existing workflow files.

## Local automation

Docs shouldn't lag behind the code, so DocAgent can update them on its own. Only changed code goes to the AI each time.

```bash
docagent auto on                 # after every commit, pull and rebase (git hooks)
docagent auto on --on save       # while you work: 30s after you stop changing files
docagent auto on --on commit save
docagent auto off                # remove the hooks / stop the watcher (your docs stay)
docagent watch                   # the watcher in the foreground
docagent status                  # up to date? what's on, last runs, the log
docagent check                   # exit 1 when the docs are behind (CI, pre-push)
```

- **After commits:** DocAgent adds a clearly marked block to `post-commit`, `post-merge` and `post-rewrite`. The block starts DocAgent in the background, so commits are never slowed down or blocked. Existing hooks keep working. A `core.hooksPath` set by the repo (e.g. Husky) is used. One set globally or system-wide (e.g. by a security or secret-scanning tool) is never changed; the hooks go in `.git/hooks` instead, which such tools usually run as well. Each commit gets its own run folder. DocAgent's own commits and the middle of a rebase or merge are skipped, and the same commit is never documented twice. With `--comments`, doc comments go on one rolling branch per working branch (`docagent/docs-main`), with a new commit on top of yours each time.
- **While you work:** one `working/` folder next to the dated runs is kept current. The watcher never edits your code.
- **Safety:** only one run at a time per project. A trigger that arrives during a run is queued once. Automatic runs use the AI without asking questions (signed-in AWS, an API key in an env var, or a local AI); pasted keys are never saved, so they can't be used. Failures appear in `docagent status` and as a desktop notification. The newest 20 dated runs are kept (`--keep-runs`).
- **Settings** are stored per clone in `.git/docagent/auto.json` (never committed, never contains keys), together with `auto.log`.
