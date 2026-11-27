# Changelog

## [0.1.0]

- Add `/agy` slash command and sequential `antigravity` delegation tool backed by the official ACP server (`agy acp`).
- Maintain a lazy warm ACP session per Pi session with live model discovery, `--model` / `--new` / `--read-only` flags, and automatic reset on session/branch changes and shutdown.
- Inject `/agy` results into Pi's conversation context silently (`CustomMessage`, truncated safely at 50 KB) with a unified single-box Markdown card and `Ctrl+O` step expansion.
- Add a cancellable (`Esc`) live streaming panel for `/agy`, rich permission prompts with paused turn deadlines, and live progress/timers for tool calls.
- Keep the native `/model` provider blocked until a model-only ACP flow is verified.
