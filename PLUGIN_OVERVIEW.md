See where your thread usage goes, which threads use the most,
and when a limit may run out at the current pace.

## What you get

- A Gauge button in the sidebar footer for connected Codex and Claude Code accounts.
- Usage: remaining quota, countdowns and forecasts, plus the Codex manual reset balance. Shows OpenCode Go, OpenRouter and Antigravity when they report usage. Also shows configured OpenAI API project limits when an admin key and project ID are set.
- GitHub Actions: remaining included monthly compute, reset countdown and a pace forecast through local GitHub CLI billing access.
- Threads: 5h and 7d rankings with thread type, model and subagent count.
  Click a row to open its thread.
- The same reports through `bb where-the-limit-goes report` for Codex.

## How it works

Antigravity quota comes from a connected provider in BB. OpenCode Go shows five-hour, weekly and monthly limits from your existing OpenCode sign-in. OpenRouter shows API-key spending and budget. API-key users can add their Go or OpenRouter key in the plugin settings.

Codex and Claude Code limit percentages come from BB's provider usage. Thread shares use tokens,
including cached input, and are labelled accordingly: they are not charges
or exact shares of the subscription limit. Forecasts are estimates. Provider API keys are used only for read-only quota requests to the corresponding service. ChatGPT web conversations are not included.

GitHub billing requires a local `gh` login with the `user` scope. If the account billing API is unavailable or uses an unsupported format, no percentage is shown.
