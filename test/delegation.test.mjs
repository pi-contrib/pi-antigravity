import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  AgentSettingsPanel,
  AskPanel,
  buildContextContent,
  buildContextPreamble,
  CommandPickerPanel,
  collectAgentQuestions,
  formatQuestionAnswers,
  formatTaskLines,
  getToolTimerText,
  truncateForLlm,
  withContext,
} from "@pi-contrib/pi-agent";
import {
  AGY_QUESTION_INSTRUCTIONS,
  AgyAcpError,
  AgyAcpSession,
  CLIENT_VERSION,
  extractAntigravityArtifactPaths,
  formatPermissionDetails,
  isAntigravityArtifactPath,
  parseAcpCommands,
  parseAskQuestions,
  redactSecrets,
  supportsSystemPromptAppend,
} from "../src/acp-client.ts";
import {
  AGY_FINISHED_NOTE,
  AGY_SKIP_ANSWER,
  buildPermissionChoices,
  CUSTOM_MESSAGE_TYPE,
  createAgyExtension,
  QUESTIONS_DISMISSED_NOTE,
} from "../src/index.ts";

const ENTER = "\r";
const ESC = "\x1b";
const SPACE = " ";
const UP = "\x1b[A";
const DOWN = "\x1b[B";

const mockAcpPath = fileURLToPath(new URL("./mock-acp.mjs", import.meta.url));
const mockSessionOptions = {
  command: process.execPath,
  settingsPath: false,
  args: [mockAcpPath],
  startupTimeoutMs: 5_000,
  turnTimeoutMs: 5_000,
  cancelGraceMs: 1_000,
};

test("CLIENT_VERSION stays in sync with package.json", () => {
  const pkg = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  assert.equal(CLIENT_VERSION, pkg.version);
});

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

  const ctx = buildContextContent({
    tagName: "antigravity_delegation",
    agentName: "Antigravity",
    task: "Review repo",
    result: {
      text: "Looks good",
      model: "Gemini 4 Neon",
      status: "end_turn",
      readOnly: true,
    },
    useStopReasonAttr: true,
  });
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
    // Concurrent ensureConnected calls coalesce onto one ACP process.
    await Promise.all([session.ensureConnected(), session.ensureConnected()]);
    assert.equal(session.isActive(), true);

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

test("extension /agy sends prompts verbatim, updates read-only & model via pi-tui Settings form, and shares session with tool", async () => {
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
  const settingsScripts = [];
  const ESC_MENU = () => false;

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
      async input() {
        return undefined;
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
          if (component instanceof AgentSettingsPanel) {
            const script = settingsScripts.shift() ?? [ESC];
            queueMicrotask(async () => {
              if (typeof script === "function") await script(component);
              else for (const key of script) component.handleInput(key);
            });
          }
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

    // 2. Toggle Read-only via /agy Settings; subsequent run auto-denies without prompting.
    queuedChoices.push((opt) => opt === "Settings...", ESC_MENU);
    settingsScripts.push([DOWN, SPACE, ESC]);
    await registeredCommand.handler("", baseCtx);
    const selectCountAfterToggle = selectCalls.length;
    await registeredCommand.handler("[need-permission] audit", baseCtx);
    assert.equal(selectCalls.length, selectCountAfterToggle);
    assert.match(
      sentMessages[1].message.details.responseText,
      /Turn 2 .*permission=cancelled/,
    );

    // 3. Switch model via the Settings submenu.
    queuedChoices.push((opt) => opt === "Settings...", ESC_MENU);
    settingsScripts.push(async (panel) => {
      for (const key of [ENTER, ..."high", ENTER]) panel.handleInput(key);
      for (
        let i = 0;
        i < 200 &&
        !/Model\s+Gemini 4 Neon \(High\)/.test(panel.render(100).join("\n"));
        i++
      ) {
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      panel.handleInput(ESC);
    });
    await registeredCommand.handler("", baseCtx);
    const menuTitle = selectCalls.at(-1).title;
    assert.match(menuTitle, /Gemini 4 Neon \(High\) · Read-only/);

    // 4. External ctx.signal aborts an active TUI /agy turn.
    const externalAbort = new AbortController();
    setTimeout(() => externalAbort.abort(), 50);
    await registeredCommand.handler("[slow] cancelled externally", {
      ...baseCtx,
      signal: externalAbort.signal,
    });
    assert.ok(
      notifications.some((n) => n.msg.includes("delegation cancelled")),
    );

    // 5. Reset session via bare /agy menu; next tool call starts at Turn 1.
    queuedChoices.push((opt) => opt === "Reset session", ESC_MENU);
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

test("redactSecrets masks Google, Anthropic/OpenAI, and bearer credentials but keeps newlines", () => {
  const input = [
    "gcloud token ya29.fakeFakeFake123",
    "key=AIzaFAKEfakeFAKE0123456789",
    "ANTHROPIC=sk-ant-fake0000000000000",
    "OPENAI=sk-fake00000000000000",
    "Authorization: Bearer fake.jwt.value",
  ].join("\n");
  const out = redactSecrets(input);
  assert.equal(out.split("\n").length, 5);
  assert.doesNotMatch(out, /fakeFakeFake123|FAKEfakeFAKE|fake0000|fake.jwt/);
  assert.match(out, /ya29\.<redacted>/);
  assert.match(out, /AIza<redacted>/);
  assert.match(out, /sk-ant-<redacted>/);
  assert.match(out, /sk-<redacted>/);
  assert.match(out, /Bearer <redacted>/);
});

test("buildPiContextPreamble renders a bounded, redacted transcript and skips earlier agy delegations", () => {
  const messages = [
    { role: "user", content: "Old message ".repeat(50), timestamp: 1 },
    {
      role: "user",
      content: [{ type: "text", text: "Refactor the parser" }],
      timestamp: 2,
    },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "private reasoning" },
        { type: "text", text: "Reading the parser first." },
        {
          type: "toolCall",
          name: "read",
          arguments: { path: "src/parser.ts" },
        },
        { type: "toolCall", name: "agy", arguments: { task: "hidden" } },
      ],
      timestamp: 3,
    },
    {
      role: "toolResult",
      toolName: "read",
      content: [
        {
          type: "text",
          text: "export const key = 'AIzaFAKEfakeFAKE0123456789';",
        },
      ],
      timestamp: 4,
    },
    {
      role: "toolResult",
      toolName: "agy",
      content: [{ type: "text", text: "earlier agy answer" }],
      timestamp: 5,
    },
    {
      role: "custom",
      customType: CUSTOM_MESSAGE_TYPE,
      content: "earlier /agy result",
      timestamp: 6,
    },
    {
      role: "bashExecution",
      command: "npm test",
      output: "1 failing",
      exitCode: 1,
      timestamp: 7,
    },
    { role: "compactionSummary", summary: "We set up the repo.", timestamp: 8 },
  ];

  const full = buildContextPreamble(messages, {
    excludeToolName: "agy",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.ok(full);
  assert.match(full.text, /^<pi_conversation>\n/);
  assert.match(full.text, /<\/pi_conversation>$/);
  assert.match(full.text, /User:\nRefactor the parser/);
  assert.match(
    full.text,
    /Pi:\nReading the parser first\.\n→ read \{"path":"src\/parser\.ts"\}/,
  );
  assert.match(full.text, /← read result:/);
  assert.match(full.text, /AIza<redacted>/);
  assert.match(full.text, /User ran \$ npm test \(exit 1\):\n1 failing/);
  assert.match(
    full.text,
    /Summary of earlier conversation:\nWe set up the repo\./,
  );
  assert.doesNotMatch(
    full.text,
    /private reasoning|hidden|earlier agy answer|earlier \/agy result|FAKEfakeFAKE/,
  );
  assert.equal(full.messageCount, 6);
  assert.equal(full.omittedCount, 0);
  assert.equal(full.latestTimestamp, 8);

  // Newest messages win within the budget; older ones are counted as omitted.
  const bounded = buildContextPreamble(messages, {
    maxChars: 300,
    excludeToolName: "agy",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.ok(bounded);
  assert.ok(bounded.messageCount < full.messageCount);
  assert.ok(bounded.omittedCount > 0);
  assert.match(bounded.text, /earlier messages omitted/);
  assert.match(bounded.text, /We set up the repo/);
  assert.doesNotMatch(bounded.text, /Old message/);

  // Incremental windows only include messages newer than what was shared.
  const delta = buildContextPreamble(messages, {
    sinceTimestamp: 7,
    excludeToolName: "agy",
    excludeCustomType: CUSTOM_MESSAGE_TYPE,
  });
  assert.ok(delta);
  assert.equal(delta.messageCount, 1);
  assert.match(delta.text, /continues the Pi context shared with you earlier/);
  assert.equal(
    buildContextPreamble(messages, {
      sinceTimestamp: 8,
      excludeToolName: "agy",
      excludeCustomType: CUSTOM_MESSAGE_TYPE,
    }),
    undefined,
  );

  assert.equal(withContext("task", undefined), "task");
  assert.match(
    withContext("do it", full),
    /<\/pi_conversation>\n\nTask:\ndo it$/,
  );
});

test("the sticky Share Pi conversation setting and the tool context flag share Pi messages once per warm session", async () => {
  const handlers = new Map();
  const sentMessages = [];
  let registeredCommand;
  let registeredTool;
  createAgyExtension(mockSessionOptions)({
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
  });

  const piMessages = [
    { role: "user", content: "Let us refactor the parser", timestamp: 1 },
    {
      role: "assistant",
      content: [{ type: "text", text: "Sure, starting with tokens." }],
      timestamp: 2,
    },
  ];
  const queuedChoices = [];
  const theme = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
  const ctx = {
    cwd: process.cwd(),
    mode: "tui",
    hasUI: true,
    signal: undefined,
    sessionManager: {
      buildSessionProjection: () => ({ messages: piMessages }),
    },
    ui: {
      theme,
      notify() {},
      async select(_title, options) {
        const matcher = queuedChoices.shift();
        return matcher ? options.find((opt) => matcher(opt)) : undefined;
      },
      async input() {
        return undefined;
      },
      async editor() {
        return undefined;
      },
      custom(factory) {
        return new Promise((resolve) => {
          const component = factory(
            { requestRender() {} },
            theme,
            { matches: () => false },
            resolve,
          );
          if (component instanceof AgentSettingsPanel) {
            queueMicrotask(() => {
              for (const key of [UP, SPACE, ESC]) component.handleInput(key);
            });
          }
        });
      },
    },
  };
  const runTool = (params) =>
    registeredTool.execute("call", params, undefined, undefined, ctx);

  try {
    // Off by default: only the task is sent.
    const plain = await runTool({ task: "plain task" });
    assert.doesNotMatch(plain.content[0].text, /pi_conversation/);
    assert.equal(plain.details.contextMessages, undefined);

    // Per-call opt-in sends the full window to the warm session.
    const first = await runTool({ task: "first task", context: true });
    assert.match(first.content[0].text, /<pi_conversation>/);
    assert.match(first.content[0].text, /Let us refactor the parser/);
    assert.match(first.content[0].text, /Task:\nfirst task/);
    assert.equal(first.details.task, "first task");
    assert.equal(first.details.contextMessages, 2);

    // A follow-up only carries messages the warm session has not seen.
    piMessages.push({ role: "user", content: "Now add tests", timestamp: 3 });
    const second = await runTool({ task: "second task", context: true });
    assert.match(second.content[0].text, /Now add tests/);
    assert.match(second.content[0].text, /continues the Pi context/);
    assert.doesNotMatch(second.content[0].text, /refactor the parser/);
    assert.equal(second.details.contextMessages, 1);

    // Nothing new: no preamble at all.
    const third = await runTool({ task: "third task", context: true });
    assert.doesNotMatch(third.content[0].text, /pi_conversation/);

    // The share toggle in /agy Settings applies to /agy tasks.
    queuedChoices.push((opt) => opt === "Settings...");
    await registeredCommand.handler("", ctx);
    piMessages.push({
      role: "user",
      content: "Check the lexer too",
      timestamp: 4,
    });
    await registeredCommand.handler("slash task", ctx);
    const slash = sentMessages.at(-1).message;
    assert.match(slash.details.responseText, /Check the lexer too/);
    assert.equal(slash.details.task, "slash task");
    assert.equal(slash.details.contextMessages, 1);
    assert.match(slash.content, /Task: slash task/);

    // A fresh session gets the full bounded window again.
    const fresh = await runTool({ task: "fresh", newSession: true });
    assert.match(fresh.content[0].text, /Let us refactor the parser/);
    assert.match(fresh.content[0].text, /Check the lexer too/);
    assert.match(fresh.content[0].text, /Turn 1 /);

    // Explicit context: false overrides the sticky setting.
    piMessages.push({ role: "user", content: "One more", timestamp: 5 });
    const optOut = await runTool({ task: "opt out", context: false });
    assert.doesNotMatch(optOut.content[0].text, /pi_conversation/);

    // New Pi session resets the sticky toggle.
    await handlers.get("session_start")?.(
      { type: "session_start", reason: "new" },
      ctx,
    );
    const afterNew = await runTool({ task: "after new" });
    assert.doesNotMatch(afterNew.content[0].text, /pi_conversation/);
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("parseAskQuestions validates payloads and formatQuestionAnswers numbers the answers", () => {
  assert.deepEqual(parseAskQuestions("t1", "nope"), []);
  const parsed = parseAskQuestions("t1", [
    { question: "Pick one?", options: ["(Recommended) A", "B", 3] },
    { question: "Pick many?", options: ["X", "Y"], is_multi_select: true },
    { question: "" },
    null,
  ]);
  assert.deepEqual(parsed, [
    {
      id: "t1:0",
      question: "Pick one?",
      options: ["(Recommended) A", "B"],
      multiSelect: false,
    },
    {
      id: "t1:1",
      question: "Pick many?",
      options: ["X", "Y"],
      multiSelect: true,
    },
  ]);
  assert.equal(
    formatQuestionAnswers([
      { question: "Pick one?", answer: "A" },
      { question: "Pick many?", answer: "X; Y" },
    ]),
    "Answers to your questions:\n1. Pick one?\n   Answer: A\n2. Pick many?\n   Answer: X; Y",
  );
});

test("collectAgentQuestions maps agy questions (including empty options and empty list) onto pi-tui 0.2.1", async () => {
  const collectAgy = (items, ctx, signal) =>
    collectAgentQuestions(
      items.map((q) => ({
        id: q.id,
        question: q.question,
        options: q.options.map((label) => ({ label })),
        multiSelect: q.multiSelect,
      })),
      ctx,
      {
        agentName: "Antigravity",
        signal,
        skipAnswer: AGY_SKIP_ANSWER,
        finishedNote: AGY_FINISHED_NOTE,
      },
    );

  // Empty question array must short-circuit instead of returning an empty completed result.
  assert.equal(
    await collectAgy(
      [],
      {
        hasUI: true,
        mode: "rpc",
        ui: { select: async () => undefined, input: async () => undefined },
      },
      undefined,
    ),
    undefined,
  );

  const questions = parseAskQuestions("t", [
    { question: "One?", options: ["(Recommended) A", "B"] },
    { question: "Many?", options: ["X", "Y", "Z"], is_multi_select: true },
    { question: "Notes?", options: [] },
  ]);
  const calls = [];
  const rpc = (picks, inputs = []) => ({
    hasUI: true,
    mode: "rpc",
    ui: {
      async select(title, options) {
        calls.push({ title, options });
        const pick = picks.shift();
        return pick ? options.find(pick) : undefined;
      },
      async input() {
        return inputs.shift();
      },
    },
  });

  const answers = await collectAgy(
    questions,
    rpc(
      [
        (o) => o === "B",
        (o) => o.endsWith("X"),
        (o) => o.endsWith("Z"),
        (o) => o === "Done selecting",
        (o) => o === "Type answer...",
      ],
      ["Keep it simple"],
    ),
    undefined,
  );
  assert.equal(
    answers.prompt,
    "Answers to your questions:\n1. One?\n   Answer: B\n2. Many?\n   Answer: X; Z\n3. Notes?\n   Answer: Keep it simple",
  );
  assert.deepEqual(answers.answers, [
    { question: "One?", answer: "B" },
    { question: "Many?", answer: "X; Z" },
    { question: "Notes?", answer: "Keep it simple" },
  ]);
  assert.equal(answers.finished, false);
  assert.match(calls[0].title, /Antigravity asks \(1\/3\): One\?/);
  assert.ok(calls[0].options.includes("A (recommended)"));
  assert.ok(calls[0].options.some((o) => o.includes("Type something")));
  assert.ok(calls[0].options.includes("Skip (let Antigravity decide)"));
  assert.ok(calls[0].options.includes("Finish questions"));

  // Skip and Finish use agy's own wording; unreached questions default to AGY_SKIP_ANSWER.
  const ended = await collectAgy(
    questions,
    rpc([(o) => o.startsWith("Skip"), (o) => o === "Finish questions"]),
    undefined,
  );
  assert.equal(ended.finished, true);
  assert.equal(
    ended.prompt,
    `Answers to your questions:\n1. One?\n   Answer: No preference, use your recommendation.\n2. Many?\n   Answer: No preference, use your recommendation.\n3. Notes?\n   Answer: No preference, use your recommendation.\n\n${AGY_FINISHED_NOTE}`,
  );

  assert.equal(await collectAgy(questions, rpc([]), undefined), undefined);
  assert.equal(
    await collectAgy(
      questions,
      { hasUI: false, mode: "json", ui: {} },
      undefined,
    ),
    undefined,
  );
});

test("AgyAcpSession tells agy to ask through ask_question when it supports system prompt appends", async () => {
  assert.equal(
    supportsSystemPromptAppend({
      agentCapabilities: {
        _meta: { antigravity: { systemPrompt: { append: true } } },
      },
    }),
    true,
  );
  assert.equal(supportsSystemPromptAppend({ agentCapabilities: {} }), false);
  assert.equal(supportsSystemPromptAppend(undefined), false);

  const session = new AgyAcpSession(process.cwd(), mockSessionOptions);
  try {
    const result = await session.runTurn("[sysprompt] hi", {
      onPermission: async () => ({ outcome: "cancelled" }),
    });
    assert.ok(
      result.text.includes(`systemPromptAppend=${AGY_QUESTION_INSTRUCTIONS}`),
      result.text,
    );
    assert.match(AGY_QUESTION_INSTRUCTIONS, /ask_question tool/);
  } finally {
    await session.close();
  }
});

test("AgyAcpSession surfaces deduped ask_question payloads", async () => {
  const session = new AgyAcpSession(process.cwd(), mockSessionOptions);
  try {
    const asked = await session.runTurn("[ask] add login", {
      onPermission: async () => ({ outcome: "cancelled" }),
    });
    assert.equal(asked.questions.length, 2);
    assert.equal(asked.questions[1].multiSelect, true);
    assert.ok(asked.activities.some((a) => a.includes("Asking questions")));
    // agy replays the answered ask_question call next round; it must not resurface.
    const answered = await session.runTurn(
      formatQuestionAnswers([{ question: "Q", answer: "A" }]),
      { onPermission: async () => ({ outcome: "cancelled" }) },
    );
    assert.deepEqual(answered.questions, []);
    // A new call in a later round still surfaces.
    const again = await session.runTurn("[ask] more", {
      onPermission: async () => ({ outcome: "cancelled" }),
    });
    assert.equal(again.questions.length, 2);
    const plain = await session.runTurn("no questions", {
      onPermission: async () => ({ outcome: "cancelled" }),
    });
    assert.deepEqual(plain.questions, []);
  } finally {
    await session.close();
  }
});

test("extension answers agy questions interactively for /agy (TUI and RPC) and the agy tool", async () => {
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

  const theme = { fg: (_c, t) => t, bg: (_c, t) => t, bold: (t) => t };
  const panelScripts = [];
  let panelOpens = 0;
  const ctx = {
    cwd: process.cwd(),
    mode: "tui",
    hasUI: true,
    signal: undefined,
    ui: {
      theme,
      notify() {},
      async select() {
        throw new Error("TUI questions must use the questionnaire panel");
      },
      async input() {
        throw new Error("TUI questions must use the questionnaire panel");
      },
      async editor() {
        return undefined;
      },
      custom(factory) {
        return new Promise((resolve) => {
          let component;
          component = factory(
            { requestRender() {} },
            theme,
            { matches: () => false },
            (value) => {
              component?.dispose?.();
              resolve(value);
            },
          );
          if (component instanceof AskPanel) {
            panelOpens += 1;
            const keys = panelScripts.shift() ?? [ESC];
            queueMicrotask(() => {
              for (const key of keys) component.handleInput(key);
            });
          }
        });
      },
    },
  };

  try {
    // /agy TUI: answer one round in AskPanel, then the follow-up turn has no questions.
    panelScripts.push([ENTER, DOWN, SPACE, DOWN, SPACE, ENTER]);
    await registeredCommand.handler("[ask] add login", ctx);
    assert.equal(panelOpens, 1);
    assert.equal(sentMessages.length, 2);
    const followUp = sentMessages[1].message.details;
    assert.match(followUp.responseText, /Turn 2 .*Answers to your questions:/s);
    assert.match(followUp.responseText, /Answer: Open self-signup/);
    assert.match(
      followUp.responseText,
      /Answer: Email \+ password; Magic link/,
    );
    assert.deepEqual(followUp.questionAnswers, {
      answers: [
        {
          question: "Who should be able to get an account?",
          answer: "Open self-signup",
        },
        {
          question: "Which sign-in methods?",
          answer: "Email + password; Magic link",
        },
      ],
      finished: false,
    });

    // /agy RPC: falls back to native dialogs consistently with the agy tool.
    const rpcPicks = [
      (o) => o === "Invite-only",
      (o) => o.includes("OAuth"),
      (o) => o === "Done selecting",
    ];
    await registeredCommand.handler("[ask] rpc login", {
      cwd: process.cwd(),
      mode: "rpc",
      hasUI: true,
      signal: undefined,
      ui: {
        notify() {},
        async select(_title, options) {
          const matcher = rpcPicks.shift();
          return matcher ? options.find(matcher) : undefined;
        },
        async input() {
          return undefined;
        },
      },
    });
    assert.equal(sentMessages.length, 4);
    assert.match(
      sentMessages[3].message.details.responseText,
      /Answer: Invite-only/,
    );

    // Esc in the panel stops after one turn.
    panelScripts.push([ESC]);
    await registeredCommand.handler("[ask] again", ctx);
    assert.equal(sentMessages.length, 5);

    // Print mode never opens dialogs.
    const logs = [];
    const originalLog = console.log;
    console.log = (...args) => logs.push(args.join(" "));
    try {
      await registeredCommand.handler("[ask] printed", {
        ...ctx,
        mode: "print",
      });
    } finally {
      console.log = originalLog;
    }
    assert.equal(sentMessages.length, 5);
    assert.ok(logs.some((line) => line.includes("[ask] printed")));

    // agy tool: skip both questions; both rounds plus answers land in one result.
    panelScripts.push([DOWN, DOWN, DOWN, ENTER, DOWN, DOWN, DOWN, DOWN, ENTER]);
    const toolRes = await registeredTool.execute(
      "call-1",
      { task: "[ask] via tool" },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(toolRes.isError, undefined);
    const text = toolRes.content[0].text;
    assert.match(text, /\[ask\] via tool/);
    assert.match(text, /User answered:/);
    assert.match(text, /No preference/);
    assert.equal(text.match(/Turn \d+ on/g)?.length, 2);
    assert.ok(!text.includes(QUESTIONS_DISMISSED_NOTE));

    // Dismissing the panel tells Pi's model not to answer on the user's behalf.
    panelScripts.push([ESC]);
    const dismissed = await registeredTool.execute(
      "call-2",
      { task: "[ask] dismissed" },
      undefined,
      undefined,
      ctx,
    );
    assert.ok(dismissed.content[0].text.endsWith(QUESTIONS_DISMISSED_NOTE));
    assert.ok(
      !dismissed.details.responseText.includes(QUESTIONS_DISMISSED_NOTE),
    );

    // Without a UI the questions are left for Pi's model; no dismissal note.
    const headless = await registeredTool.execute(
      "call-3",
      { task: "[ask] headless" },
      undefined,
      undefined,
      { ...ctx, hasUI: false, mode: "json" },
    );
    assert.ok(!headless.content[0].text.includes(QUESTIONS_DISMISSED_NOTE));
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
  }
});

test("formatTaskLines renders structured answers (including multi-paragraph text) cleanly", () => {
  const answers = [
    { question: "How should users sign in?", answer: "Email + password" },
    { question: "Anything else?", answer: "Paragraph one\n\nParagraph two" },
  ];
  assert.equal(
    formatQuestionAnswers(answers),
    "Answers to your questions:\n1. How should users sign in?\n   Answer: Email + password\n2. Anything else?\n   Answer: Paragraph one\n           \n           Paragraph two",
  );

  assert.deepEqual(
    formatTaskLines("ignored when structured", { answers }, { maxLength: 110 }),
    [
      "▸ Your answers",
      "  1. How should users sign in? → Email + password",
      "  2. Anything else? → Paragraph one Paragraph two",
    ],
  );
  assert.deepEqual(
    formatTaskLines("ignored", { answers, finished: true }, { maxItems: 1 }),
    [
      "▸ Your answers",
      "  1. How should users sign in? → Email + password",
      "  … 1 more",
      "  (Finished questions early)",
    ],
  );
  assert.deepEqual(
    formatTaskLines("Review src/auth.ts   now", undefined, { maxLength: 110 }),
    ["▸ Review src/auth.ts now"],
  );
});

test("getToolTimerText clears its interval when partial renders stop", () => {
  const state = { startedAt: Date.now() };
  let invalidations = 0;
  const label = getToolTimerText(state, true, false, undefined, () => {
    invalidations += 1;
  });
  assert.match(label ?? "", /^Elapsed /);
  assert.ok(state.interval);

  // Completing the tool clears the interval cleanly.
  const doneLabel = getToolTimerText(state, false, false, 1500, () => {
    invalidations += 1;
  });
  assert.equal(doneLabel, "Took 1.5s");
  assert.equal(state.interval, undefined);
  assert.equal(invalidations, 0);
});

test("AgyAcpSession ingests ACP availableCommands, replaces on available_commands_update, and wires /agy Commands...", async () => {
  assert.deepEqual(parseAcpCommands("invalid"), []);
  assert.deepEqual(
    parseAcpCommands([
      { name: "/plan", description: "Plan it", input: { hint: "<goal>" } },
      { name: "compact", description: "Compact" },
      { name: "  " },
    ]),
    [
      {
        name: "plan",
        description: "Plan it",
        hasInput: true,
        inputHint: "<goal>",
      },
      {
        name: "compact",
        description: "Compact",
        hasInput: false,
        inputHint: undefined,
      },
    ],
  );

  const session = new AgyAcpSession(process.cwd(), mockSessionOptions);
  try {
    await session.ensureConnected();
    assert.deepEqual(
      session.getAvailableCommands().map((c) => c.name),
      ["plan", "grill-me", "compact", "exit"],
    );

    await session.runTurn("[update-commands] refresh", {
      onPermission: async () => ({ outcome: "cancelled" }),
    });
    assert.deepEqual(session.getAvailableCommands(), [
      {
        name: "boost",
        description: "Deep multi-angle reasoning",
        hasInput: true,
        inputHint: "<challenge>",
      },
    ]);

    await session.runTurn("[clear-commands] clear", {
      onPermission: async () => ({ outcome: "cancelled" }),
    });
    assert.deepEqual(session.getAvailableCommands(), []);
  } finally {
    await session.close();
  }
  assert.deepEqual(session.getAvailableCommands(), []);

  // End-to-end /agy Commands..., tab-completion, and slash-safe context ordering
  const handlers = new Map();
  const sentMessages = [];
  let registeredCommand;
  createAgyExtension(mockSessionOptions)({
    on(event, handler) {
      handlers.set(event, handler);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool() {},
    registerCommand(_name, options) {
      registeredCommand = options;
    },
    sendMessage(message, options) {
      sentMessages.push({ message, options });
    },
  });

  // Cold start: completions never spawn agy
  assert.equal(registeredCommand.getArgumentCompletions("/"), null);

  const theme = {
    fg: (_c, t) => t,
    bg: (_c, t) => t,
    bold: (t) => t,
    italic: (t) => t,
    underline: (t) => t,
    strikethrough: (t) => t,
  };
  const keybindings = {
    matches: (data, id) =>
      (data === ESC && id === "tui.select.cancel") ||
      (data === ENTER && id === "tui.select.confirm") ||
      (data === DOWN && id === "tui.select.down"),
  };
  let selectCount = 0;
  const editorTitles = [];
  const tempCwd = mkdtempSync(join(tmpdir(), "pi-agy-cmd-"));
  const ctx = {
    cwd: tempCwd,
    mode: "tui",
    hasUI: true,
    signal: undefined,
    ui: {
      theme,
      notify() {},
      async select(_title, options) {
        selectCount += 1;
        if (selectCount === 1) {
          assert.deepEqual(options, [
            "Delegate task...",
            "Commands...",
            "Settings...",
          ]);
          return "Commands...";
        }
        return undefined;
      },
      async input() {
        return undefined;
      },
      async editor(title) {
        editorTitles.push(title);
        return "Add OAuth2 PKCE";
      },
      custom(factory) {
        return new Promise((resolve) => {
          let component;
          component = factory(
            { requestRender() {} },
            theme,
            keybindings,
            (v) => {
              component?.dispose?.();
              resolve(v);
            },
          );
          if (component instanceof CommandPickerPanel) {
            queueMicrotask(() => {
              // Pick first command (/plan, which has inputHint "<goal>")
              component.handleInput(ENTER);
            });
          }
        });
      },
    },
  };

  try {
    await registeredCommand.handler("", ctx);
    assert.deepEqual(editorTitles, ["Antigravity /plan — <goal>:"]);
    assert.equal(sentMessages.length, 1);
    assert.match(
      sentMessages[0].message.details.responseText,
      /: \/plan Add OAuth2 PKCE$/,
    );

    // Warm completions list discovered commands minus denylisted /exit
    const completions = registeredCommand.getArgumentCompletions("/");
    assert.deepEqual(
      completions?.map((c) => c.value),
      ["/plan ", "/grill-me ", "/compact"],
    );
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
    rmSync(tempCwd, { recursive: true, force: true });
  }
});

test("isAntigravityArtifactPath and extractAntigravityArtifactPaths filter brain artifacts and ignore scratch/system dirs", () => {
  const planPath =
    "/home/u/.gemini/antigravity-cli/brain/abc-123/implementation_plan.md";
  const scratchPath =
    "/home/u/.gemini/antigravity-cli/brain/abc-123/scratch/notes.md";
  const sysPath =
    "/home/u/.gemini/antigravity-cli/brain/abc-123/.system_generated/log.md";

  assert.equal(isAntigravityArtifactPath(planPath), true);
  assert.equal(isAntigravityArtifactPath(scratchPath), false);
  assert.equal(isAntigravityArtifactPath(sysPath), false);

  const extracted = extractAntigravityArtifactPaths(
    `See [plan](file://${planPath}#L5-L10) and ${scratchPath}`,
  );
  assert.deepEqual(extracted, [planPath]);
});

test("pi-antigravity mirrors brain/<id>/*.md artifacts into .agents/plans/ and rewrites response links", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-agy-mirror-"));
  const repo = join(root, "repo");
  const brainDir = join(root, ".gemini", "antigravity-cli", "brain", "sess-1");
  mkdirSync(repo, { recursive: true });
  mkdirSync(brainDir, { recursive: true });

  const extPlan = join(brainDir, "implementation_plan.md");
  writeFileSync(extPlan, "# Agy Plan v1\n\nStep 1", "utf8");

  let tool;
  const handlers = new Map();
  createAgyExtension(mockSessionOptions)({
    on(event, fn) {
      handlers.set(event, fn);
      return () => {};
    },
    registerMessageRenderer() {},
    registerTool(def) {
      tool = def;
    },
    registerCommand() {},
    sendMessage() {},
  });

  const ctx = {
    cwd: repo,
    hasUI: false,
    mode: "rpc",
    signal: undefined,
    ui: { notify() {} },
  };

  try {
    const res = await tool.execute(
      "t-art-1",
      { task: `/plan Add SSO [artifact:${extPlan}] file://${extPlan}#L1-L2` },
      undefined,
      undefined,
      ctx,
    );
    assert.equal(res.isError, undefined);
    assert.equal(res.details.planFiles?.length, 1);
    const rel = res.details.planFiles[0];
    assert.match(
      rel,
      /^\.agents\/plans\/\d{4}-\d{2}-\d{2}-\d{4}-agy-add-sso.*\.md$/,
    );
    assert.equal(
      readFileSync(join(repo, rel), "utf8"),
      "# Agy Plan v1\n\nStep 1",
    );
    assert.match(res.content[0].text, new RegExp(`Plan file: ${rel}`));
    assert.match(
      res.details.responseText,
      new RegExp(`file://${join(repo, rel)}#L1-L2`),
    );

    // Revision in the same warm session overwrites the same .agents/plans/ file in place
    writeFileSync(extPlan, "# Agy Plan v2\n\nUpdated", "utf8");
    const res2 = await tool.execute(
      "t-art-2",
      { task: `Revise [artifact:${extPlan}]` },
      undefined,
      undefined,
      ctx,
    );
    assert.deepEqual(res2.details.planFiles, [rel]);
    assert.equal(
      readFileSync(join(repo, rel), "utf8"),
      "# Agy Plan v2\n\nUpdated",
    );
  } finally {
    await handlers.get("session_shutdown")?.(
      { type: "session_shutdown", reason: "quit" },
      ctx,
    );
    rmSync(root, { recursive: true, force: true });
  }
});
