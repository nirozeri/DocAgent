# Security policy

## Reporting a vulnerability

Please **do not** open a public issue. Use GitHub's private reporting instead: go to the repository's **Security** tab → **Report a vulnerability**. You'll get a reply within a few days.

Please include what's affected, steps to reproduce, and the impact you see.

## Supported versions

Security fixes go into the latest release.

## How DocAgent handles your code and keys

- Your code is sent only to the AI provider you choose. With a local AI (Ollama, LM Studio, …) nothing leaves your machine.
- There is no telemetry.
- API keys are read from environment variables or typed in for one run; they are never written to disk by DocAgent. Don't put keys in `.docagent.yml` — use `apiKeyEnv` to name the environment variable instead.
- `docagent ui` listens on `127.0.0.1` only and requires a one-time key included in the link it opens.
- Git hooks added by `docagent auto on` are a clearly marked block and are removed by `docagent auto off`.
