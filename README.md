# pi-antigravity

Delegate tasks from [Pi](https://pi.dev) to the official [Antigravity CLI](https://antigravity.google/docs/install?tab=cli) (`agy`) over ACP v1 stdio.

- **`/agy <task>`** — Run Antigravity directly from Pi with live streaming progress, `Esc` cancellation, and interactive permission approval. Completed results are added silently to Pi's conversation context so follow-up prompts to Pi can reference them immediately.
- **`antigravity` tool** — Lets Pi's active model delegate to `agy` when you explicitly ask it to (e.g., *"Ask Antigravity to review `src/auth.ts`"*).
- **Warm ACP session** — Reuses a lazy, session-scoped `agy acp` process across follow-up turns in the same Pi session, and resets automatically on `/new`, `/fork`, `/resume`, `/reload`, `/tree` branch switches, or exit.

> **Scope note:** This is an explicit co-agent delegation extension, not a native `/model` provider. Antigravity owns its internal agent loop and tools over ACP. See [Issue #1 evaluation](./docs/issue-1-evaluation.md) and the [UX & Architecture Spec](./docs/spec.md).

## Install and sign in

Use Node.js 22+ and install `agy` from the [official Antigravity distribution](https://antigravity.google/docs/install?tab=cli). Sign in outside Pi:

```sh
agy --version
agy acp --login
```

The extension never installs `agy`, asks for an API key, or reads private CLI credential or session files. It launches `agy` from `PATH` in Pi's active working directory.

## Usage

Load locally for one Pi session:

```sh
npm ci --ignore-scripts
npm run check
npm run lint
npm test
pi -e "$PWD"
```

### Slash command (`/agy`)

```text
/agy Review the current project and report the three most important issues.
/agy --read-only Audit src/auth.ts for token leaks.
/agy --model gemini-4-neon-high Explain how the ACP session lifecycle works.
/agy --new Start a fresh Antigravity session for this task.
/agy
```

- **Bare `/agy`** opens an interactive menu in TUI mode: *Delegate task…* (multi-line editor), *Delegate read-only task…*, *Switch model…* (live ACP model list), and *Reset session*.
- **Leading flags** (`--new`, `--read-only`, `--model <id>`) support Tab completion, including live-discovered model IDs after `--model `.
- **Live progress & cancel:** In TUI mode, `/agy` replaces the editor with a bordered streaming panel showing phase, model, elapsed time, recent tool steps, and a live response tail. Press `Esc` to cancel at any time.
- **Follow-ups:** Results render in a single card with full Markdown (`Ctrl+O` toggles the full tool/thought step log) and are saved as a Pi `CustomMessage` (`triggerTurn: false`) so your next message to Pi can act on Antigravity's output.

### Permissions & read-only mode

When `agy` requests permission to edit files or run commands, Pi pauses the 5-minute turn deadline and shows the action details (file paths / command summary) alongside ACP's approval choices.

- Pass `--read-only` (command) or `readOnly: true` (tool) to auto-deny permission prompts without interrupting reviews.
- In non-interactive modes (`print`, `json`), permission requests are always denied.
- The extension never passes `--dangerously-skip-permissions`.

## Verification

Credential-free checks:

```sh
npm ci --ignore-scripts
npm run check
npm run lint
npm test
npm pack --dry-run
```

Optional real smoke test (never in CI):

```text
/agy --read-only Reply with exactly: ACP smoke test passed.
```

Run it in a disposable workspace with a signed-in `agy`.
