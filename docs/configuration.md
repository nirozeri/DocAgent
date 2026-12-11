# Configuration and AI providers

Optional `.docagent.yml` (or `.docagent.json`) in the repo (command-line flags take precedence):

```yaml
formats: [knowledge, llms-txt, agents-md, markdown, html]
exclude: ["**/generated/**"]
concurrency: 5
llm:                         # tuning, used only when you pick this AI
  provider: anthropic        # which AI the tuning is for: ollama | openai | anthropic | bedrock | codex
  model: claude-sonnet-5-5
  maxTokens: 1024
  temperature: 0.3
  totalBudget: 500000        # approximate token cap for the run (see below)
```

**A repository's config is untrusted input.** DocAgent documents other people's code (a pasted link is cloned and read), so the repo's own file is read as data only, never run: `docagent.config.js` and friends are not loaded. It may only set the keys above. It can't choose which AI your code goes to, its address (`baseUrl`, `host`, `region`), which key or environment variable is used (`apiKey`, `apiKeyEnv`), the output folder, or whether DocAgent changes files (`inlineDocs`). Anything else is ignored, and you're told so. Pick those yourself: with flags (`--ai`, `--model`, `--base-url`, `--region`, `-o`, `--inline-docs`), in the app, or in a config file you pass explicitly with `--config <file>`. That file is yours, so it is trusted in full.

`totalBudget` is a soft cap: each request reserves its prompt (estimated at 4 characters per token) plus `maxTokens` before it's sent, and a request that wouldn't fit is skipped. Real use can differ from the estimate by a little, and a Claude model that uses its whole answer budget thinking gets one longer retry.

## Providers

When you use a hosted provider, DocAgent sends source excerpts to that provider for summarization. Choose a local provider to process them on your machine, or use `--ai none` to generate docs without a model.

| Provider | Credentials |
|---|---|
| `ollama` | none — install from [ollama.com](https://ollama.com), `ollama pull qwen2.5-coder:7b` |
| `openai` | `OPENAI_API_KEY` (not needed for local servers via `baseUrl`) |
| `openai` + `baseUrl` | any OpenAI-compatible service or gateway. Gemini, Mistral, Groq, OpenRouter, DeepSeek, xAI and Together are recognised — paste just the host name, and their usual key variable (`GEMINI_API_KEY`, `MISTRAL_API_KEY`, …) is used |
| `anthropic` | `ANTHROPIC_API_KEY` |
| `bedrock` | your normal AWS credentials (`aws configure`, SSO, or env vars) |
| `codex` | none — uses the [Codex](https://github.com/openai/codex) CLI installed on your computer, with its own sign-in and model (`model: default`, or any model Codex accepts). Slower: every request runs `codex exec` (read-only, in an empty folder) |

Cloned repos and remembered settings live in `~/.docagent` (override with `DOCAGENT_HOME`).
