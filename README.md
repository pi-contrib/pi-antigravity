# Pi Antigravity

> Delegate tasks from [Pi](https://pi.dev) to Google's [Antigravity CLI](https://antigravity.google/docs/install?tab=cli) (`agy`) over ACP — live streaming, `Esc` cancel, interactive permissions, and shared conversation context.

[![CI](https://github.com/pi-contrib/pi-antigravity/actions/workflows/ci.yml/badge.svg)](https://github.com/pi-contrib/pi-antigravity/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/pi-contrib/pi-antigravity)](https://github.com/pi-contrib/pi-antigravity/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

## How it works

Pi Antigravity connects Pi to your signed-in `agy` CLI over the official ACP v1 stdio protocol (`agy acp`):

- **`/agy <task>`** — Runs Antigravity directly from Pi inside a cancellable (`Esc`) live streaming panel showing phase, model, elapsed time, recent tool steps, and a live response tail. Completed results are saved silently as a Pi `CustomMessage` (`triggerTurn: false`) so your next message to Pi can reference Antigravity's output without burning an extra Pi turn. Any top-level `brain/<id>/*.md` plan/artifact files Antigravity writes (or inline `/plan` responses) are automatically mirrored into `.agents/plans/` (auto-excluded in `.git/info/exclude`) with links rewritten to the repo copy so other agents can read them.
- **`/agy` menu & `Commands...`** — Running `/agy` with no arguments opens a compact action menu (`Delegate task...`, `Commands...`, `Settings...`, and `Reset session`) whose title shows the current configuration. **`Commands...`** lazily connects `agy acp` and opens a searchable picker of Antigravity's ACP-advertised slash commands, skills, and workflows (e.g. `/plan`, `/grill-me`, `/boost`, `/goal`, `/compact`), which also autocomplete and dispatch inline via `/agy /<cmd> ...`. **Settings** opens a `@pi-contrib/pi-tui` form where you can choose the live ACP **Model**, **Permissions** (`Ask` / `Read-only`), and **Share Pi conversation** (`On` / `Off`) together (`Tab`/`Shift+Tab` to move, `Ctrl+Enter`/`Ctrl+S` to save, `Esc` to discard) and return to the action menu to delegate in one go.
- **`agy` tool** — Lets Pi's active model delegate to Antigravity sequentially when you explicitly ask it to (e.g., *"Ask Antigravity to review `src/auth.ts`"*), with optional `model`, `readOnly`, `context`, and `newSession` parameters, and `Ctrl+O` expanding the full step log and Markdown output.
- **Warm ACP session** — Reuses a lazy, session-scoped `agy acp` process across follow-up turns in the same Pi session, and resets automatically on `/new`, `/fork`, `/resume`, `/reload`, `/tree` branch switches, or exit.

> **Scope note:** Pi Antigravity is an explicit co-agent delegation extension, not a native `/model` provider. Antigravity retains its own agent loop and tools over ACP.

## Requirements

- Pi 1.6.1 or newer; Node.js 22+
- The official [Antigravity CLI (`agy`)](https://antigravity.google/docs/install?tab=cli) on `PATH`, signed in outside Pi:

```sh
agy --version
agy acp --login
```

The extension never installs `agy`, asks for an API key, or reads private CLI credential or session files.

## Installation

Install the latest code from GitHub without a registry login:

```sh
pi install git:github.com/pi-contrib/pi-antigravity
```

Or, after configuring npm authentication for `npm.pkg.github.com` and the `@pi-contrib` scope, install the latest release from GitHub Packages:

```sh
pi install npm:@pi-contrib/pi-antigravity
```

For a reproducible install, append a release tag (for GitHub) or a version (for npm). Restart Pi or run `/reload`.

## Usage

```text
/agy Review the current project and report the three most important issues.
/agy
```

- When `agy` requests permission to edit files or run commands, Pi pauses the 5-minute turn deadline and shows the action details (file paths / command summary) alongside ACP's approval choices.
- Set **Permissions** to `Read-only` in `/agy` → `Settings...` (or pass `readOnly: true` in the `agy` tool) to auto-deny permission prompts during unattended reviews.
- **Sharing Pi context** — By default Antigravity receives only your task (plus whatever it reads from the repo itself). Turn on **Share Pi conversation** in `/agy` → `Settings...`, or pass `context: true` to the `agy` tool, to prepend a `<pi_conversation>` transcript of the current Pi branch: user and assistant messages, tool calls, trimmed tool and `!` shell output, and compaction summaries. Newest messages win within a ~24k-character budget, secrets are redacted, thinking and earlier Antigravity delegations are left out, and a warm session only receives messages it hasn't seen yet. Without the toggle, just reference files by path — Antigravity reads them itself.
- When `agy` asks structured questions (for example `/agy /grill Add a login page`), Pi asks them one at a time in the shared `@pi-contrib/pi-tui` question panel, docked at the bottom: `↑↓` or `1`–`9` + `Enter` to pick, `Space` to tick options on multi-choice questions, `←` to revisit the previous question with your picks restored, *Type something.* for your own answer (or direct text input when a question has no preset options), *Skip* to let Antigravity decide, and *Finish questions* to stop and let Antigravity use its recommendations for the rest. Recommended options are marked and preselected. The answers are sent back automatically as the next turn, and this repeats until `agy` stops asking. UIs without custom components (e.g. RPC) get plain dialogs with the same choices for both `/agy` and the `agy` tool. Press `Esc` to stop; questions still appear as text in the response. This works in Read-only mode too, since questions are not permissions. The extension appends a short instruction to agy's system prompt (when agy supports it) so that agy asks through its `ask_question` tool instead of writing questions as plain text, so the panel works for any request, not just `/grill`.
- In non-interactive modes (`print`, `json`), permission requests are always denied and questions are only printed as text. The extension never passes `--dangerously-skip-permissions`.

## Development

Use Node.js 22 locally or enter the Nix dev shell with `nix develop`:

```sh
npm ci --ignore-scripts
npm run check
npm run lint
npm test
npm pack --dry-run
nix flake check
pi -e ./src/index.ts
```

Run `npm run format` to apply Biome formatting, import sorting, and safe lint fixes. Automated tests use a mock stdio ACP server and never require a signed-in `agy`.

Optional real smoke test in a disposable workspace with a signed-in `agy`:

```text
/agy Reply with exactly: ACP smoke test passed.
```

Release Please opens release PRs from conventional commits on `main`. Merging one updates the manifest and changelog, tags `vX.Y.Z`, creates a GitHub Release, and publishes `@pi-contrib/pi-antigravity` to GitHub Packages after CI passes. Configure Actions to create pull requests and allow `GITHUB_TOKEN` package publication in the organization.

## License

MIT.
