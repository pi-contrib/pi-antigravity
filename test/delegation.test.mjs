import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AgyAcpError,
  AgyAcpSession,
  formatPermissionDetails,
} from "../src/acp-client.ts";
import {
  buildContextContent,
  buildPermissionChoices,
  CUSTOM_MESSAGE_TYPE,
  createAgyExtension,
  truncateForLlm,
} from "../src/index.ts";

const mockAcpPath = fileURLToPath(new URL("./mock-acp.mjs", import.meta.url));
const mockSessionOptions = {
  command: process.execPath,
  args: [mockAcpPath],
  startupTimeoutMs: 5_000,
  turnTimeoutMs: 5_000,
  cancelGraceMs: 1_000,
};

test("buildPermissionChoices disambiguates duplicate option labels", () => {
  const choices = buildPermissionChoices([
    { optionId: "allow_1", name: "Allow", kind: "allow_once" },
    { optionId: "allow_2", name: "Allow", kind: "allow_always" },
    { optionId: "deny", name: "Deny", kind: "reject_once" },
  ]);
  assert.deepEqual(choices, [
    { label: "Allow (allow_1)", optionId: "allow_1" },
    { label: "Allow (allow_2)", optionId: "allow_2" },
    { label: "Deny", optionId: "deny" },
  ]);
});

test("formatPermissionDetails extracts relative paths, commands, and redacts tokens", () => {
  const cwd = "/workspace/app";
  const formatted = formatPermissionDetails(
    {
      sessionId: "s1",
      toolCall: {
        title: "Run shell command",
        locations: [{ path: "/workspace/app/src/index.ts", line: 42 }],
        rawInput: {
          command:
            "curl -H 'Authorization: Bearer secret123' https://example.com",
        },
      },
      options: [],
    },
    cwd,
  );
  assert.equal(formatted.title, "Run shell command");
  assert.match(formatted.detail ?? "", /src\/index\.ts:42/);
  assert.match(formatted.detail ?? "", /Bearer <redacted>/);
  assert.doesNotMatch(formatted.detail ?? "", /secret123/);
});

test("truncateForLlm and buildContextContent cap large responses safely", () => {
  const huge = "x".repeat(80_000);
  const truncated = truncateForLlm(huge);
  assert.ok(Buffer.byteLength(truncated, "utf8") < 60_000);
  assert.match(truncated, /Output truncated/);

  const ctx = buildContextContent(
    "Review repo",
    { text: "Looks good", model: "Gemini 4 Neon", stopReason: "end_turn" },
    true,
  );
  assert.match(
    ctx,
    /<antigravity_delegation model="Gemini 4 Neon" stopReason="end_turn" readOnly="true">/,
  );
  assert.match(ctx, /Task: Review repo/);
  assert.match(ctx, /Looks good/);
});

test("AgyAcpSession reuses warm session, switches models, streams previews, and handles graceful cancel", async () => {
  const session = new AgyAcpSession(process.cwd(), mockSessionOptions);
  try {
    const activities = [];
    const first = await session.runTurn("Hello world", {
      onPermission: async () => ({ outcome: "cancelled" }),
      onActivity: (a) => activities.push(a),
    });
    assert.match(
      first.text,
      /Turn 1 on mock-session-\d+ \(gemini-4-neon-medium\): Hello world/,
    );
    assert.equal(first.model, "Gemini 4 Neon (Medium)");
    assert.ok(
      activities.some(
        (a) => a.phase === "message" && a.preview?.includes("Turn 1"),
      ),
    );
    assert.ok(
      first.activities.some((a) => a.includes("Completed (Read package.json)")),
    );
    assert.equal(session.getAvailableModels().length, 2);

    // Second turn reuses the exact same warm session and switches model.
    const second = await session.runTurn("Follow up", {
      model: "gemini-4-neon-high",
      onPermission: async () => ({ outcome: "cancelled" }),
    });
    assert.match(
      second.text,
      /Turn 2 on mock-session-\d+ \(gemini-4-neon-high\): Follow up/,
    );
    assert.equal(second.model, "Gemini 4 Neon (High)");

    // Graceful cancel aborts the in-flight turn without killing the warm session.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    await assert.rejects(
      () =>
        session.runTurn("[slow] long work", {
          signal: ac.signal,
          onPermission: async () => ({ outcome: "cancelled" }),
        }),
      (error) => error instanceof AgyAcpError && error.cancelled === true,
    );
    assert.equal(session.isActive(), true);

    // Turn after cancel continues on the same warm session.
    const third = await session.runTurn("After cancel", {
      onPermission: async () => ({ outcome: "cancelled" }),
    });
    assert.match(
      third.text,
      /Turn 4 on mock-session-\d+ \(gemini-4-neon-high\): After cancel/,
    );
  } finally {
    await session.close();
  }
});

test("AgyAcpSession pauses turn timeout while waiting on permission approval", async () => {
  const session = new AgyAcpSession(process.cwd(), {
    ...mockSessionOptions,
    turnTimeoutMs: 200,
  });
  try {
    const result = await session.runTurn("[need-permission] run tests", {
      onPermission: async (req) => {
        await new Promise((resolve) => setTimeout(resolve, 300));
        return { outcome: "selected", optionId: req.options[0].optionId };
      },
    });
    assert.match(result.text, /permission=selected:allow_once/);
  } finally {
    await session.close();
  }
});

test("extension /agy sends prompts verbatim, toggles read-only & model via menu, and shares session with tool", async () => {
  const handlers = new Map();
  const sentMessages = [];
  let registeredCommand;
  let registeredTool;

  const pi = {
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool(tool) {
      registeredTool = tool;
    },
    registerCommand(_name, options) {
      registeredCommand = options;
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
  };

  createAgyExtension(mockSessionOptions)(pi);

  const notifications = [];
  const selectCalls = [];
  const queuedChoices = [];
  const theme = {
    fg: (_c, t) => t,
    bg: (_c, t) => t,
    bold: (t) => t,
  };
  const keybindings = { matches: () => false };
  const fakeTui = { requestRender() {} };

  const baseCtx = {
    cwd: process.cwd(),
    mode: "tui",
    hasUI: true,
    signal: undefined,
    ui: {
      theme,
      notify(msg, type) {
        notifications.push({ msg, type });
      },
      async select(title, options, opts) {
        selectCalls.push({ title, options, opts });
        if (queuedChoices.length > 0) {
          const matcher = queuedChoices.shift();
          return options.find((opt) => matcher(opt));
        }
        return options[0];
      },
      async editor() {
        return undefined;
      },
      custom(factory) {
        return new Promise((resolve) => {
          let component;
          component = factory(fakeTui, theme, keybindings, (value) => {
            component?.dispose?.();
            resolve(value);
          });
        });
      },
    },
  };

  try {
    // 1. Prompt starting with -- is passed verbatim (no flag parsing).
    await registeredCommand.handler(
      "--literal [need-permission] check",
      baseCtx,
    );
    assert.equal(selectCalls.length, 1);
    assert.equal(selectCalls[0].opts?.blockedKind, "permission");
    assert.match(selectCalls[0].title, /src\/index\.ts:10/);
    assert.match(selectCalls[0].title, /npm test/);
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].message.customType, CUSTOM_MESSAGE_TYPE);
    assert.deepEqual(sentMessages[0].options, { triggerTurn: false });
    assert.match(
      sentMessages[0].message.details.responseText,
      /Turn 1 .*permission=selected:allow_once: --literal/,
    );

    // 2. Toggle Read-only via bare /agy menu; subsequent run auto-denies without prompting.
    queuedChoices.push((opt) => opt.includes("switch to Read-only"));
    await registeredCommand.handler("", baseCtx);
    const selectCountAfterToggle = selectCalls.length;
    await registeredCommand.handler("[need-permission] audit", baseCtx);
    assert.equal(selectCalls.length, selectCountAfterToggle);
    assert.match(
      sentMessages[1].message.details.responseText,
      /Turn 2 .*permission=cancelled/,
    );

    // 3. Switch model via bare /agy menu.
    queuedChoices.push(
      (opt) => opt === "Switch model...",
      (opt) => opt.includes("gemini-4-neon-high"),
    );
    await registeredCommand.handler("", baseCtx);

    // 4. Reset session via bare /agy menu; next tool call starts at Turn 1.
    queuedChoices.push((opt) => opt === "Reset session");
    await registeredCommand.handler("", baseCtx);

    const toolRes = await registeredTool.execute(
      "call-1",
      { task: "tool follow up" },
      undefined,
      undefined,
      baseCtx,
    );
    assert.equal(toolRes.isError, undefined);
    assert.match(toolRes.content[0].text, /Turn 1 /);
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      baseCtx,
    );
  }
});
