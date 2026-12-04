import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { AgyAcpError, AgyAcpSession } from "../src/acp-client.ts";
import { CUSTOM_MESSAGE_TYPE, createAgyExtension } from "../src/index.ts";

const mockAcpPath = fileURLToPath(new URL("./mock-acp.mjs", import.meta.url));
const mockSessionOptions = {
  command: process.execPath,
  settingsPath: false,
  args: [mockAcpPath],
  startupTimeoutMs: 5_000,
  turnTimeoutMs: 5_000,
  cancelGraceMs: 1_000,
};

function createTheme() {
  return {
    fg: (_color, text) => text,
    bg: (_color, text) => text,
    bold: (text) => text,
    italic: (text) => text,
    underline: (text) => text,
    strikethrough: (text) => text,
  };
}

function setup(mode = "tui", options = mockSessionOptions) {
  const events = [];
  const theme = createTheme();
  const keybindings = {
    matches: (data, id) => data === "\x1b" && id === "tui.select.cancel",
  };
  const fakeTui = {
    requestRender() {
      events.push(["render"]);
    },
  };
  let tool;
  let command;
  let messageRenderer;
  const lifecycle = new Map();
  /** Matchers consumed by ctx.ui.select; `null` simulates Esc. */
  const selectQueue = [];
  /** Key scripts (or functions) run against the settings panel when it opens. */
  const settingsScripts = [];

  createAgyExtension(options)({
    on(event, handler) {
      lifecycle.set(event, handler);
      return () => {};
    },
    registerMessageRenderer(type, renderer) {
      messageRenderer = { type, renderer };
    },
    registerTool(value) {
      tool = value;
    },
    registerCommand(_name, value) {
      command = value;
    },
    sendMessage(message, opts) {
      events.push(["message", message, opts]);
    },
  });

  const ctx = {
    mode,
    hasUI: mode === "tui" || mode === "rpc",
    cwd: process.cwd(),
    signal: undefined,
    ui: {
      theme,
      notify(msg, type) {
        events.push(["notify", msg, type]);
      },
      async select(title, choices, opts) {
        events.push(["select", title, choices, opts]);
        if (selectQueue.length > 0) {
          const matcher = selectQueue.shift();
          return matcher
            ? choices.find((choice) => matcher(choice))
            : undefined;
        }
        return choices[0];
      },
      async editor(title) {
        events.push(["editor", title]);
        return "Editor drafted task";
      },
      custom(factory) {
        events.push(["custom:open"]);
        return new Promise((resolve, reject) => {
          let component;
          let resolved = false;
          const done = (value) => {
            if (resolved) return;
            resolved = true;
            component?.dispose?.();
            events.push(["custom:close"]);
            resolve(value);
          };
          component = factory(fakeTui, theme, keybindings, done);
          events.push(["custom:component", component]);
          if (
            component.render(100).join("\n").includes("Antigravity settings")
          ) {
            const script = settingsScripts.shift() ?? ["\x1b"];
            Promise.resolve()
              .then(async () => {
                if (typeof script === "function") await script(component);
                else for (const key of script) component.handleInput(key);
              })
              .catch(reject);
          }
        });
      },
    },
  };

  return {
    ctx,
    events,
    theme,
    tool,
    command,
    messageRenderer,
    lifecycle,
    selectQueue,
    settingsScripts,
  };
}

test("/agy in TUI runs inside ctx.ui.custom live panel and sends one CustomMessage", async () => {
  const { command, ctx, events, lifecycle } = setup("tui");
  try {
    await command.handler("Inspect package.json", ctx);
    assert.ok(events.some(([type]) => type === "custom:open"));
    assert.ok(events.some(([type]) => type === "custom:close"));

    const componentEvent = events.find(([type]) => type === "custom:component");
    const panelLines = componentEvent[1].render(100).join("\n");
    assert.match(panelLines, /Antigravity/);
    assert.match(panelLines, /esc to cancel/);

    const sent = events.filter(([type]) => type === "message");
    assert.equal(sent.length, 1);
    assert.equal(sent[0][1].customType, CUSTOM_MESSAGE_TYPE);
    assert.deepEqual(sent[0][2], { triggerTurn: false });
    assert.match(sent[0][1].details.responseText, /Inspect package\.json/);
  } finally {
    await lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("/agy Escape cancellation notifies without injecting a CustomMessage", async (t) => {
  t.mock.method(AgyAcpSession.prototype, "runTurn", async (_task, opts) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    if (opts.signal?.aborted) {
      throw new AgyAcpError("Antigravity delegation was cancelled.", {
        cancelled: true,
      });
    }
    throw new AgyAcpError("Antigravity delegation was cancelled.", {
      cancelled: true,
    });
  });

  const { command, ctx, events } = setup("tui");
  await command.handler("Long task", ctx);

  assert.equal(events.filter(([type]) => type === "message").length, 0);
  assert.ok(
    events.some(
      ([type, msg, level]) =>
        type === "notify" && /cancelled/i.test(msg) && level === "info",
    ),
  );
});

test("message renderer displays single card with collapsed step count and expands all steps", () => {
  const { messageRenderer } = setup("tui");
  const styledTheme = {
    ...createTheme(),
    fg: (color, text) => (text ? `<${color}>${text}</${color}>` : text),
  };
  const message = {
    customType: CUSTOM_MESSAGE_TYPE,
    content: "context text",
    display: true,
    details: {
      delegated: true,
      task: "Audit auth",
      model: "Gemini 4 Neon (High)",
      stopReason: "end_turn",
      durationMs: 2400,
      readOnly: true,
      activities: [
        "○ Thought for 0.8s",
        "● Completed (Read src/auth.ts)",
        "● Completed (Grep token)",
      ],
      responseText: "All checks passed.",
    },
  };

  const collapsed = messageRenderer
    .renderer(
      message,
      { expanded: false, outputPad: 1, keyHint: () => "ctrl+o to view steps" },
      styledTheme,
    )
    .render(120)
    .join("\n");
  assert.match(collapsed, /<success>✓ Antigravity<\/success>/);
  assert.match(collapsed, /<text>Gemini 4 Neon \(High\)<\/text>/);
  assert.match(collapsed, /\[read-only\]/);
  assert.match(collapsed, /2\.4s/);
  assert.match(collapsed, /3 steps \(ctrl\+o to view steps\)/);
  assert.match(collapsed, /All checks passed\./);

  const expanded = messageRenderer
    .renderer(
      message,
      { expanded: true, outputPad: 1, keyHint: () => "ctrl+o to view steps" },
      styledTheme,
    )
    .render(120)
    .join("\n");
  assert.match(expanded, /Thought for 0\.8s/);
  assert.match(expanded, /Completed \(Read src\/auth\.ts\)/);
  assert.match(expanded, /Completed \(Grep token\)/);
});

test("antigravity tool renders call header, partial progress, and collapsed 15-line Markdown preview", () => {
  const { tool, theme } = setup("tui");
  const state = {};

  const callText = tool
    .renderCall(
      { task: "Review project", model: "gemini-4-neon-high", readOnly: true },
      theme,
      { executionStarted: true, expanded: false, state },
    )
    .render(100)
    .join("\n");
  assert.match(callText, /agy gemini-4-neon-high \[read-only\]/);
  assert.match(callText, /Review project/);

  const partialText = tool
    .renderResult(
      {
        content: [{ type: "text", text: "Waiting for approval: npm test" }],
        details: {
          partial: true,
          phase: "permission",
          statusText: "Waiting for approval: npm test",
          model: "Gemini 4 Neon (High)",
          activities: ["● Completed (Read package.json)"],
          preview: "Line A\nLine B",
        },
      },
      { expanded: false, isPartial: true },
      theme,
      { state, isError: false, invalidate: () => {}, keyHint: () => "" },
    )
    .render(100)
    .join("\n");
  assert.match(partialText, /⚠ Waiting for approval: npm test/);
  assert.match(partialText, /Completed \(Read package\.json\)/);
  assert.match(partialText, /Line B/);

  const longBody = Array.from(
    { length: 30 },
    (_, i) => `Item line ${i + 1}`,
  ).join("\n\n");
  const collapsed = tool
    .renderResult(
      {
        content: [{ type: "text", text: longBody }],
        details: {
          delegated: true,
          task: "Review project",
          model: "Gemini 4 Neon (High)",
          stopReason: "end_turn",
          durationMs: 3100,
          activities: ["● Completed (Read package.json)"],
          responseText: longBody,
        },
      },
      { expanded: false, isPartial: false },
      theme,
      {
        state,
        isError: false,
        durationMs: 3100,
        invalidate: () => {},
        keyHint: () => "ctrl+o to expand",
      },
    )
    .render(100)
    .join("\n");
  assert.match(
    collapsed,
    /✓ Completed · Gemini 4 Neon \(High\) · Took 3\.1s · 1 step/,
  );
  assert.match(collapsed, /more lines, ctrl\+o to expand/);
  assert.doesNotMatch(collapsed, /Item line 30/);

  const expanded = tool
    .renderResult(
      {
        content: [{ type: "text", text: longBody }],
        details: {
          delegated: true,
          task: "Review project",
          model: "Gemini 4 Neon (High)",
          stopReason: "end_turn",
          durationMs: 3100,
          activities: ["● Completed (Read package.json)"],
          responseText: longBody,
        },
      },
      { expanded: true, isPartial: false },
      theme,
      {
        state,
        isError: false,
        durationMs: 3100,
        invalidate: () => {},
        keyHint: () => "ctrl+o to expand",
      },
    )
    .render(100)
    .join("\n");
  assert.match(expanded, /Completed \(Read package\.json\)/);
  assert.match(expanded, /Item line 30/);
});

test("Antigravity falls back from a stale saved model and warns once", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-agy-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "agy.json");
  writeFileSync(
    settingsPath,
    JSON.stringify({ antigravity: { model: "gone" } }),
  );
  const s = setup("rpc", { ...mockSessionOptions, settingsPath });
  t.after(() => s.lifecycle.get("session_shutdown")());
  const run = (model) =>
    s.tool.execute(
      "turn",
      { task: "test fallback", model },
      undefined,
      undefined,
      s.ctx,
    );
  assert.equal(
    (await run("gemini-4-neon-high")).details.model,
    "Gemini 4 Neon (High)",
  );
  assert.equal((await run()).details.model, "Gemini 4 Neon (Medium)");
  assert.equal((await run()).details.model, "Gemini 4 Neon (Medium)");
  assert.deepEqual(
    s.events.filter(
      ([type, , level]) => type === "notify" && level === "warning",
    ),
    [
      [
        "notify",
        'Saved Antigravity model "gone" is unavailable; using default.',
        "warning",
      ],
    ],
  );
});

test("Antigravity settings discover models only on demand and apply the selection across reset and restart", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-agy-settings-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsPath = join(dir, "agy.json");
  const options = { ...mockSessionOptions, settingsPath };
  const tuiSetup = setup("tui", options);
  const connect = t.mock.method(AgyAcpSession.prototype, "ensureConnected");
  const changeModel = t.mock.method(AgyAcpSession.prototype, "setModel");
  const open = async (script) => {
    tuiSetup.selectQueue.push((o) => o === "Settings...", null);
    tuiSetup.settingsScripts.push(script);
    await tuiSetup.command.handler("", tuiSetup.ctx);
    return tuiSetup.events.filter(([type]) => type === "select").at(-1)[1];
  };
  try {
    assert.equal(
      await open(["\x1b[A", " ", "\x1b[A", " ", "\x1b"]),
      "Antigravity · Read-only · +Pi context · idle",
    );
    assert.equal(connect.mock.callCount(), 0);
    assert.equal(
      await open(async (panel) => {
        const screen = () => panel.render(100).join("\n");
        panel.handleInput("\r");
        assert.match(screen(), /Connecting to Antigravity/);
        for (
          let i = 0;
          i < 200 && !screen().includes("Gemini 4 Neon (High)");
          i++
        )
          await delay(10);
        assert.match(screen(), /Default \(Gemini 4 Neon \(Medium\)\)/);
        for (const key of "high") panel.handleInput(key);
        panel.handleInput("\r");
        for (
          let i = 0;
          i < 200 && !/Model\s+Gemini 4 Neon \(High\)/.test(screen());
          i++
        )
          await delay(10);
        assert.match(screen(), /Model\s+Gemini 4 Neon \(High\)/);
        panel.handleInput("\x1b");
      }),
      "Antigravity · Gemini 4 Neon (High) · Read-only · +Pi context · active session",
    );
    assert.equal(changeModel.mock.callCount(), 1);
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {
      antigravity: {
        model: "gemini-4-neon-high",
        permissions: "readOnly",
        shareContext: true,
      },
    });
    tuiSetup.selectQueue.push((o) => o === "Reset session", null);
    await tuiSetup.command.handler("", tuiSetup.ctx);
    assert.match(
      tuiSetup.events.filter(([type]) => type === "select").at(-1)[1],
      /Gemini 4 Neon \(High\).*idle$/,
    );
    await tuiSetup.command.handler("After reset", tuiSetup.ctx);
    assert.equal(
      tuiSetup.events.find(([type]) => type === "message")[1].details.model,
      "Gemini 4 Neon (High)",
    );
  } finally {
    await tuiSetup.lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      tuiSetup.ctx,
    );
  }

  const rpcSetup = setup("rpc", options);
  try {
    await rpcSetup.command.handler("RPC task", rpcSetup.ctx);
    assert.equal(
      rpcSetup.events.find(([type]) => type === "message")[1].details.model,
      "Gemini 4 Neon (High)",
    );
    assert.equal(
      rpcSetup.events.some(([type]) => type === "custom:open"),
      false,
    );
    assert.equal(
      rpcSetup.events.filter(([type]) => type === "message").length,
      1,
    );
    rpcSetup.selectQueue.push(
      (o) => o === "Settings...",
      (o) => o.startsWith("Model:"),
      (o) => o.startsWith("Default (Gemini 4 Neon (Medium))"),
      null,
      null,
    );
    await rpcSetup.command.handler("", rpcSetup.ctx);
    assert.deepEqual(JSON.parse(readFileSync(settingsPath, "utf8")), {
      antigravity: {
        permissions: "readOnly",
        shareContext: true,
      },
    });
    await rpcSetup.command.handler("After choosing default", rpcSetup.ctx);
    assert.equal(
      rpcSetup.events.filter(([type]) => type === "message").at(-1)[1].details
        .model,
      "Gemini 4 Neon (Medium)",
    );
  } finally {
    await rpcSetup.lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      rpcSetup.ctx,
    );
  }
});
