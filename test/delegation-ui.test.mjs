import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgyAcpError, AgyAcpSession } from "../src/acp-client.ts";
import { CUSTOM_MESSAGE_TYPE, createAgyExtension } from "../src/index.ts";

const mockAcpPath = fileURLToPath(new URL("./mock-acp.mjs", import.meta.url));
const mockSessionOptions = {
  command: process.execPath,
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
        return new Promise((resolve) => {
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
            setTimeout(async () => {
              if (typeof script === "function") await script(component);
              else for (const key of script) component.handleInput(key);
            }, 0);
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

test("bare /agy opens an action menu; Settings is a persistent SettingsList screen; RPC mode skips ctx.ui.custom", async () => {
  const UP = "\x1b[A";
  const DOWN = "\x1b[B";
  const ENTER = "\r";
  const ESC = "\x1b";
  const tuiSetup = setup("tui");
  try {
    await tuiSetup.command.handler("", tuiSetup.ctx);
    const selectEvent = tuiSetup.events.find(([type]) => type === "select");
    assert.deepEqual(selectEvent[2], ["Delegate task...", "Settings..."]);
    assert.equal(selectEvent[1], "Antigravity · idle");
    assert.ok(tuiSetup.events.some(([type]) => type === "editor"));
    assert.ok(tuiSetup.events.some(([type]) => type === "message"));

    // One settings visit: toggle permissions and sharing in place, switch
    // model through the picker, then Esc back to the action menu.
    const screens = [];
    tuiSetup.selectQueue.push((o) => o === "Settings...", null);
    tuiSetup.settingsScripts.push(async (panel) => {
      screens.push(panel.render(100).join("\n"));
      panel.handleInput(DOWN); // Permissions
      panel.handleInput(ENTER);
      panel.handleInput(DOWN); // Share Pi conversation
      panel.handleInput(ENTER);
      screens.push(panel.render(100).join("\n"));
      panel.handleInput(UP);
      panel.handleInput(UP); // Model
      panel.handleInput(ENTER);
      screens.push(panel.render(100).join("\n"));
      panel.handleInput(DOWN);
      panel.handleInput(ENTER); // async setModel
      for (let i = 0; i < 100; i += 1) {
        const text = panel.render(100).join("\n");
        if (/Model\s+Gemini 4 Neon \(High\)/.test(text)) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      screens.push(panel.render(100).join("\n"));
      panel.handleInput(ESC); // close settings
    });
    await tuiSetup.command.handler("", tuiSetup.ctx);

    const [initial, afterToggles, modelPicker, afterModel] = screens;
    assert.match(initial, /Antigravity settings/);
    assert.match(initial, /Model\s+Gemini 4 Neon \(Medium\)/);
    assert.match(initial, /Permissions\s+Ask/);
    assert.match(initial, /Share Pi conversation\s+off/);
    assert.match(afterToggles, /Permissions\s+Read-only/);
    assert.match(afterToggles, /Share Pi conversation\s+on/);
    assert.match(modelPicker, /Models reported live by Antigravity/);
    assert.match(modelPicker, /Gemini 4 Neon \(High\)/);
    assert.match(afterModel, /Model\s+Gemini 4 Neon \(High\)/);

    // Esc from settings returned to the action menu, whose title reflects the changes.
    const menus = tuiSetup.events.filter(([type]) => type === "select");
    assert.equal(
      menus.at(-1)[1],
      "Antigravity · Gemini 4 Neon (High) · Read-only · +Pi context · active session",
    );
    assert.ok(menus.at(-1)[2].includes("Reset session"));
  } finally {
    await tuiSetup.lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      tuiSetup.ctx,
    );
  }

  const rpcSetup = setup("rpc");
  try {
    await rpcSetup.command.handler("RPC task", rpcSetup.ctx);
    assert.equal(
      rpcSetup.events.some(([type]) => type === "custom:open"),
      false,
    );
    assert.equal(
      rpcSetup.events.filter(([type]) => type === "message").length,
      1,
    );
  } finally {
    await rpcSetup.lifecycle.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      rpcSetup.ctx,
    );
  }
});
