# pi-antigravity UX & Architecture Specification

## 1. Purpose & Non-Goals

`@pi-contrib/pi-antigravity` integrates the official Antigravity CLI (`agy`) into Pi as an **on-demand co-agent** over the documented ACP v1 stdio protocol (`agy acp`).

### Guardrails & Non-Goals
- **Not a `/model` provider:** Until Google documents a model-only ACP contract ([Issue #1](./issue-1-evaluation.md)), this package does not register synthetic models or sentinel auth in Pi's `/model` or `/login` menus.
- **Zero private CLI coupling:** Never installs `agy`, asks for API keys, reads private CLI credential/SQLite files, or persists a model catalog to disk.
- **Safe permissions:** Never passes `--dangerously-skip-permissions`. Unattended modes (`print`, `json`) and `--read-only` delegations fail closed (`cancelled`) on permission requests.
- **Sanitized diagnostics:** All upstream ACP error excerpts redact bearer/OAuth/API token shapes before reaching the TUI, LLM context, or stdout.
- **Quiet chrome:** Never adds persistent lines to Pi's startup header or status footer.

---

## 2. Conversation & Context Model

### Manual `/agy` Runs
- Completed `/agy` runs inject **one** `CustomMessage` (`customType: "antigravity-delegation"`) via `pi.sendMessage(..., { triggerTurn: false })` instead of two TUI-only `CustomEntry` rows.
- **Why:** Follow-up prompts in Pi (e.g., *"Fix issue #1 from Antigravity's review"*) immediately see both the delegated task and Antigravity's answer in session context without automatically burning a Pi LLM turn.
- **Context safety:** The LLM-facing `content` string wraps the task, metadata, and response in `<antigravity_delegation>` tags and truncates using Pi's `truncateHead()` (`DEFAULT_MAX_BYTES` = 50 KB, `DEFAULT_MAX_LINES` = 2,000) so large outputs never overflow Pi's context window. The TUI renderer reads the full display response (bounded at `MAX_OUTPUT_CHARS` = 200,000) from `message.details`.
- **Cancelled runs:** Pressing `Esc` during `/agy` aborts the turn and shows an info notification (`Antigravity delegation cancelled`) without polluting Pi's LLM context. Failed runs notify or render an error card without injecting broken context.

### LLM-Callable `antigravity` Tool
- Registered with `executionMode: "sequential"` so concurrent tool calls cannot race on the shared ACP session.
- **Parameters:**
  - `task: string` — Task instructions to send to Antigravity.
  - `model?: string` — Optional ACP model ID override for the session.
  - `readOnly?: boolean` — Auto-deny edit/command permission requests without prompting the user (ideal for code reviews and second opinions).
  - `newSession?: boolean` — Reset the warm ACP session before running this task.
- **System prompt guidance (`promptSnippet` & `promptGuidelines`):**
  - `promptSnippet`: `"Delegate a task to the Antigravity CLI agent (agy) when explicitly requested by the user"`
  - `promptGuidelines`: Instruct Pi's active model to call `antigravity` **only** when the user explicitly asks to consult, ask, or delegate to Antigravity / `agy`—never proactively on normal coding turns.

---

## 3. ACP Session Lifecycle (Warm Session per Pi Session)

Instead of cold-starting and killing `agy acp` on every invocation, the extension maintains **at most one lazy, session-scoped `AgyAcpSession`** in memory:

1. **Lazy initialization:** Nothing spawns when the extension loads. On the first delegation (or when opening the model picker), spawn `agy acp --disable-telemetry --process-per-session` in `ctx.cwd`, run `initialize` + `session/new`, and cache `sessionId`, `currentModelId`, and live `availableModels` / `configOptions` in memory.
2. **Multi-turn reuse:** Subsequent `/agy` commands and `antigravity` tool calls send `session/prompt` to the existing `sessionId`, preserving Antigravity's conversational context and avoiding startup latency.
3. **Model switching:** Passing `model` (via `--model <id>`, the `/agy` menu, or tool params) calls `session/set_config_option` (`configId: "model"`) on the warm session and updates the in-memory active model.
4. **In-flight cancellation:** Aborting a turn sends `session/cancel` (`{ sessionId }`). If `session/prompt` resolves (`stopReason: "cancelled"`) within a short grace window (2s), the warm process stays reusable for future turns; if `agy` hangs, tear down and reap the child process tree.
5. **Automatic reset & cleanup boundaries:**
   - `session_start` (`reason` in `"new" | "resume" | "fork" | "reload"`): close any existing ACP session.
   - `session_tree` (when `newLeafId !== oldLeafId`): close any existing ACP session so branching/rewinding Pi never leaves stale `agy` state.
   - `session_shutdown`: close and reap the child process tree (`SIGTERM` → 1s → `SIGKILL`).

---

## 4. `/agy` Command Ergonomics

Single slash command: `/agy` (short, matches the `agy` CLI binary name; no duplicate `/antigravity` alias cluttering the `/` menu).

### Direct Invocation & Leading Flags
```text
/agy [--new] [--read-only] [--model <id>] <task>
/agy --new
```
- Leading flags are parsed only at the start of the argument string so natural-language tasks containing `--` are preserved verbatim.
- `--new`: Resets the active ACP session. Used alone (`/agy --new`), it resets the session, shows `Antigravity session reset`, and returns. Combined with `<task>`, it starts a fresh session and runs `<task>`.
- `--read-only`: Auto-denies ACP permission requests during this turn.
- `--model <id>`: Switches the ACP session model before running `<task>` (or switches the model alone if no `<task>` follows).
- **Autocomplete (`getArgumentCompletions`):** Completes leading flags (`--new`, `--read-only`, `--model `) and, once a warm session has discovered models, completes valid model IDs after `--model `.

### Bare `/agy` Menu (TUI Mode)
Running `/agy` with no arguments opens `ctx.ui.select` titled with live session state (e.g., `Antigravity · Gemini 4 Neon (High) · active session` or `Antigravity · idle`):
1. **Delegate task...** — Opens `ctx.ui.editor("Delegate task to Antigravity:")` and runs if non-empty.
2. **Delegate read-only task...** — Opens `ctx.ui.editor("Delegate read-only task to Antigravity:")` and runs with `readOnly: true`.
3. **Switch model...** — Connects lazily if needed, displays live ACP models (`current` marked), and updates the session model.
4. **Reset session** — Closes the active ACP session/process (shown when a session is active).

*(In non-TUI modes, bare `/agy` notifies `Usage: /agy [--new] [--read-only] [--model <id>] <task>`.)*

---

## 5. Live Execution & Streaming UX

### Manual `/agy` in TUI Mode (`ctx.ui.custom`)
While `/agy` runs, replace the editor slot temporarily using `ctx.ui.custom()`:
- **Locks the prompt editor** so users cannot accidentally submit overlapping prompts or commands.
- **Handles cancellation:** Pressing `Esc` (`keybindings.matches(data, "tui.select.cancel")`) aborts the turn immediately.
- **Dialog-stack friendly:** When `agy` requests permission, Pi's `extensionDialogs` stack automatically pushes `ctx.ui.select()` into focus over the live panel and pops back to the live panel once answered.
- **Visual layout (width-clamped via `truncateToWidth`):**
  - Top & bottom `DynamicBorder`
  - **Status line:** `<spinner> Antigravity · <model> · <phase> · <elapsed>` (phases clearly distinguish `Starting ACP…`, `Thinking…`, `Running: <tool>`, `Responding…`, `Waiting for approval…`, `Cancelling…`)
  - **Recent activity (up to 4 lines):** Completed thought/tool steps (`○ Thought for 2.4s`, `● Completed (Read src/index.ts)`)
  - **Live response tail (up to 6 lines):** Streaming tail of `agent_message_chunk` text so the user sees progress immediately instead of staring at a spinner for minutes
  - **Footer hint:** `esc to cancel` (via `keyHint("tui.select.cancel", "to cancel")`)

### `antigravity` Tool Streaming (`isPartial: true`)
- Honors the `signal` parameter passed to `execute(toolCallId, params, signal, onUpdate, ctx)`.
- Uses `startToolTimer(context)` in `renderCall` and `toolTimerText(context, isPartial)` in `renderResult` so live elapsed time ticks every second and settles to `Took Xs` when complete.
- Displays current phase + model badge, last 4 completed activities, and a compact tail preview of streaming output inside Pi's standard pending tool box.

---

## 6. Permission Approval UX

When `agy` sends `session/request_permission`:

1. **Auto-deny gates:** Immediately return `{ outcome: "cancelled" }` without prompting if:
   - `readOnly === true` for this delegation,
   - `!ctx.hasUI` (`print` or `json` mode),
   - `signal?.aborted`, or `options` is empty.
2. **Rich action summary:** Extract human-readable context from `params.toolCall`:
   - Title / tool name / kind (`title ?? name ?? kind`)
   - File paths from `locations` (shortened relative to `cwd` when possible)
   - Command or key input summary from `rawInput` / `content` (sanitized, single-line, bounded length)
3. **Paused turn deadline:** Pause the 5-minute `TURN_TIMEOUT_MS` timer while the permission prompt is open, and resume/reset the remaining turn timer once the user responds.
4. **Safe option selection:** Call `ctx.ui.select(promptTitle, formattedLabels, { signal, blockedKind: "permission" })`, mapping unique display labels back to exact `{ optionId }` entries so duplicate option names cannot collide.

---

## 7. Final Transcript Card Design

Both entry points use **one outer box**—never nested `Box`-in-`Box` containers—making Antigravity visually distinct from Pi's own unboxed assistant messages while avoiding double padding.

### `/agy` Message Card (`registerMessageRenderer`)
Rendered inside a single `Box(outputPad, 1, customMessageBg)`:
- **Header:** `<icon> Antigravity · <model> · <duration>` (+ `[read-only]` if set, + human stop reason when not `end_turn`)
  - `✓` (`success`) on normal `end_turn`
  - `◆` (`warning`) on `max_tokens` / `max_turn_requests` / unknown stop reason
  - `✗` (`error`) on `refusal` / error
- **Task line:** `▸ <task>` (1-line truncated preview when collapsed; full prompt text when expanded)
- **Activity log:**
  - *Collapsed:* `● <N> steps (<keyHint("app.tools.expand", "to view steps")>)` (omitted if 0 steps)
  - *Expanded (`Ctrl+O`):* Full chronological list of all thoughts and tool calls (not capped at 6)
- **Response body:** Rendered as **full themed `Markdown`** (`getMarkdownTheme()`) in both collapsed and expanded states, since the user explicitly asked `/agy` to read the output.

### `antigravity` Tool Card (`renderCall` + `renderResult`, default shell)
Rendered inside Pi's standard `ToolExecutionComponent` box (`padding 0, 0` on child components):
- **`renderCall`:** `antigravity` (`toolTitle` bold) + optional model badge (`text`) + `[read-only]` / `[new]` tags (`muted`) + compact task preview (`dim`; full multiline task when `expanded`).
- **`renderResult` (final):**
  - Status summary line: `<icon> <outcome>` + model + `toolTimerText` (`Took 12.4s`) + step count (`3 steps`).
  - *Collapsed:* Renders response as themed `Markdown` truncated cleanly to **15 visual lines** (`truncateToVisualLines`) with `… N more lines (<keyHint("app.tools.expand", "to expand")>)`.
  - *Expanded (`Ctrl+O`):* Shows the full chronological activity list followed by the complete themed `Markdown` response.

---

## 8. Modes, Diagnostics & Test Plan

### Mode Behavior Matrix
| Mode | `hasUI` | Live Progress | Permissions | Final Output |
| --- | --- | --- | --- | --- |
| `tui` | `true` | `ctx.ui.custom()` streaming panel (command) / partial tool card (tool) | Interactive `select` (`blockedKind: "permission"`) unless `readOnly` | `CustomMessage` card / Tool card |
| `rpc` | `true` | Tool `onUpdate` events (skips TUI-only `custom()`) | RPC `select` unless `readOnly` | `CustomMessage` / Tool result |
| `print` | `false` | None | Auto-denied (`cancelled`) | Clean formatted header + response to stdout (command) / Tool result |
| `json` | `false` | Tool `onUpdate` events | Auto-denied (`cancelled`) | `CustomMessage` event / Tool result |

### Actionable Error Copy
- **Missing binary (`ENOENT`):** `Antigravity CLI (agy) was not found on PATH. Install it from https://antigravity.google/docs/install?tab=cli and run 'agy acp --login'.`
- **Auth required (`-32000` / unauthenticated):** `Antigravity sign-in required. Run 'agy acp --login' in your terminal, then retry.`

### Implementation Plan (Once Approved)
1. **`src/acp-client.ts`:** Refactor `AgyAcpClient` into a reusable session-capable client supporting warm `session/new` reuse, live model list inspection + `session/set_config_option`, streaming output previews in `DelegationActivity`, rich `PermissionRequest` metadata extraction, turn-timeout pausing during permission prompts, and graceful `session/cancel` without killing healthy sessions.
2. **`src/index.ts`:** Rewrite extension wiring with session lifecycle hooks (`session_start`, `session_tree`, `session_shutdown`), `/agy` flag parser + completions + bare interactive menu, `ctx.ui.custom` live streaming panel, `pi.sendMessage` + `registerMessageRenderer` with 50 KB context truncation, and unified `antigravity` tool `renderCall` / `renderResult`.
3. **Metadata & Docs (`package.json`, `flake.nix`, `README.md`):** Update package descriptions from "provider scaffold" to co-agent delegation, include `docs/spec.md` (or keep packaged file list aligned with tests), and rewrite `README.md` around real workflows.
4. **Tests (`tests/`):** Add credential-free unit & integration tests using a mock Node stdio ACP server script covering warm session reuse, `--new` / tree / shutdown resets, streaming updates, `Esc` cancellation, `readOnly` & interactive permissions, context truncation, and TUI component rendering.
