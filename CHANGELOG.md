# Changelog

## [0.7.0](https://github.com/pi-contrib/pi-antigravity/compare/v0.6.0...v0.7.0) (2026-12-04)


### Features

* adopt persistent agent settings ([154ca13](https://github.com/pi-contrib/pi-antigravity/commit/154ca13d673c531fb0be544a41f9ea7fde6df22f))

## [0.6.0](https://github.com/pi-contrib/pi-antigravity/compare/v0.5.0...v0.6.0) (2026-12-03)


### Features

* mirror Antigravity brain artifacts into .agents/plans/ ([#10](https://github.com/pi-contrib/pi-antigravity/issues/10)) ([c0b462c](https://github.com/pi-contrib/pi-antigravity/commit/c0b462c10c587e6bf2277c15e7decd2eceb42536))

## [0.5.0](https://github.com/pi-contrib/pi-antigravity/compare/v0.4.0...v0.5.0) (2026-12-03)


### Features

* expose ACP slash commands in /agy Commands..., completions, and inline dispatch ([50a0575](https://github.com/pi-contrib/pi-antigravity/commit/50a05757f0f5c9308c8ee23a57787d494bf6849d))

## [0.4.0](https://github.com/pi-contrib/pi-antigravity/compare/v0.3.0...v0.4.0) (2026-12-03)


### Features

* migrate to @pi-contrib/pi-agent and pi-tui 0.2.1 ([#7](https://github.com/pi-contrib/pi-antigravity/issues/7)) ([e4742f5](https://github.com/pi-contrib/pi-antigravity/commit/e4742f5d853bc08ef36fbe966e8ba29981543c2a))

## [0.3.0](https://github.com/pi-contrib/pi-antigravity/compare/v0.2.0...v0.3.0) (2026-11-28)


### Features

* answer agy ask_question prompts from the shared question panel ([#5](https://github.com/pi-contrib/pi-antigravity/issues/5)) ([4427919](https://github.com/pi-contrib/pi-antigravity/commit/44279199c91565899099ecc0aa3d264e2b9cc25b))

## [0.2.0](https://github.com/pi-contrib/pi-antigravity/compare/v0.1.1...v0.2.0) (2026-11-28)


### Features

* share Pi conversation context and add /agy settings screen ([dffa66b](https://github.com/pi-contrib/pi-antigravity/commit/dffa66b838d7de8f1859bc350aff1e1c2365a9c7))

## [0.1.1](https://github.com/pi-contrib/pi-antigravity/compare/v0.1.0...v0.1.1) (2026-11-28)


### Bug Fixes

* drop deleted docs from package manifest and ship test ([5301054](https://github.com/pi-contrib/pi-antigravity/commit/5301054258a9299bda664e9c05980236d9a108ce))

## [0.1.0]

- Add `/agy` slash command and sequential `agy` delegation tool backed by the official ACP server (`agy acp`).
- Maintain a lazy warm ACP session per Pi session with a `/agy` interactive menu for model switching, read-only permissions toggle, and session reset, plus automatic reset on session/branch changes and shutdown.
- Inject `/agy` results into Pi's conversation context silently (`CustomMessage`, truncated safely at 50 KB) with a unified single-box Markdown card and `Ctrl+O` step expansion.
- Add a cancellable (`Esc`) live streaming panel for `/agy`, rich permission prompts with paused turn deadlines, and live progress/timers for tool calls.
- Keep the native `/model` provider blocked until a model-only ACP flow is verified.
