import { createInterface } from "node:readline";

let currentModel = "gemini-4-neon-medium";
let turnCount = 0;
let nextRequestId = 1000;
let activePromptId = null;
let activeSlowTimer = null;
let lastAskCall = null;
let systemPromptAppend;
const pendingPermissionResolvers = new Map();

const availableModels = [
  { modelId: "gemini-4-neon-medium", name: "Gemini 4 Neon (Medium)" },
  { modelId: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
];

const initialAvailableCommands = [
  {
    name: "/plan",
    description: "Create an implementation plan",
    input: { hint: "<goal>" },
  },
  {
    name: "grill-me",
    description: "Interactive design interview",
    input: { hint: "<topic>" },
  },
  {
    name: "compact",
    description: "Compact the current conversation",
  },
  {
    name: "exit",
    description: "Exit Antigravity CLI",
  },
];

const sessionId = `mock-session-${process.pid}`;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function modelConfigOptions() {
  return [
    {
      id: "model",
      currentValue: currentModel,
      options: availableModels.map((m) => ({ value: m.modelId, name: m.name })),
    },
  ];
}

function requestPermission(toolCall) {
  const id = nextRequestId++;
  return new Promise((resolve) => {
    pendingPermissionResolvers.set(id, resolve);
    send({
      jsonrpc: "2.0",
      id,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall,
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          {
            optionId: "allow_always",
            name: "Allow for session",
            kind: "allow_always",
          },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      },
    });
  });
}

async function handlePrompt(id, params) {
  turnCount += 1;
  activePromptId = id;
  const text = params?.prompt?.[0]?.text ?? "";

  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "agent_thought_chunk",
        content: { type: "text", text: "Analyzing request..." },
      },
    },
  });

  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: `tool-${turnCount}`,
        title: "Read package.json",
        kind: "read",
        status: "in_progress",
      },
    },
  });

  // Real agy replays the previous round's ask_question call (same toolCallId)
  // when it receives the answers; clients must not ask those questions again.
  if (text.startsWith("Answers to your questions:") && lastAskCall) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: lastAskCall.toolCallId,
          name: "ask_question",
          kind: "other",
          status: "completed",
          args: lastAskCall.args,
          rawInput: lastAskCall.args,
        },
      },
    });
  }

  if (text.includes("[ask]")) {
    const args = {
      questions: [
        {
          question: "Who should be able to get an account?",
          options: ["(Recommended) Open self-signup", "Invite-only"],
          is_multi_select: false,
        },
        {
          question: "Which sign-in methods?",
          options: ["(Recommended) OAuth", "Email + password", "Magic link"],
          is_multi_select: true,
        },
      ],
    };
    lastAskCall = { toolCallId: `ask-${turnCount}`, args };
    // agy sends the payload on both the call and its update; clients must dedupe.
    for (const [sessionUpdate, status] of [
      ["tool_call", "in_progress"],
      ["tool_call_update", "completed"],
    ]) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate,
            toolCallId: `ask-${turnCount}`,
            name: "ask_question",
            kind: "other",
            status,
            args,
            rawInput: args,
          },
        },
      });
    }
  }

  if (text.includes("[update-commands]")) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [
            {
              name: "boost",
              description: "Deep multi-angle reasoning",
              input: { hint: "<challenge>" },
            },
          ],
        },
      },
    });
  } else if (text.includes("[clear-commands]")) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: [],
        },
      },
    });
  }

  let permissionSummary = "";
  if (text.includes("[need-permission]")) {
    const decision = await requestPermission({
      toolCallId: `perm-${turnCount}`,
      title: "Run shell command",
      kind: "execute",
      locations: [{ path: `${process.cwd()}/src/index.ts`, line: 10 }],
      rawInput: { command: "npm test" },
    });
    permissionSummary = ` permission=${decision?.outcome?.outcome ?? "unknown"}`;
    if (decision?.outcome?.optionId) {
      permissionSummary += `:${decision.outcome.optionId}`;
    }
  }

  const artifactMatch = /\[artifact:([^\]]+)\]/.exec(text);
  if (artifactMatch?.[1]) {
    const artifactPath = artifactMatch[1];
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: `art-${turnCount}`,
          title: "Write implementation_plan.md",
          name: "write_to_file",
          kind: "edit",
          status: "completed",
          locations: [{ path: artifactPath }],
          rawInput: { TargetFile: artifactPath },
        },
      },
    });
  }

  send({
    jsonrpc: "2.0",
    method: "session/update",
    params: {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: `tool-${turnCount}`,
        title: "Read package.json",
        status: "completed",
      },
    },
  });

  if (text.includes("[slow]")) {
    await new Promise((resolve) => {
      activeSlowTimer = setTimeout(() => {
        activeSlowTimer = null;
        resolve();
      }, 5_000);
    });
    if (activePromptId !== id) {
      return;
    }
  }

  const appended = text.includes("[sysprompt]")
    ? ` systemPromptAppend=${systemPromptAppend ?? "none"}`
    : "";
  const reply = `Turn ${turnCount} on ${sessionId} (${currentModel})${permissionSummary}${appended}: ${text}`;
  const mid = Math.ceil(reply.length / 2);
  for (const chunk of [reply.slice(0, mid), reply.slice(mid)]) {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        },
      },
    });
  }

  activePromptId = null;
  send({
    jsonrpc: "2.0",
    id,
    result: { stopReason: "end_turn" },
  });
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (
    typeof msg.id === "number" &&
    ("result" in msg || "error" in msg) &&
    pendingPermissionResolvers.has(msg.id)
  ) {
    const resolve = pendingPermissionResolvers.get(msg.id);
    pendingPermissionResolvers.delete(msg.id);
    resolve(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        authRequired: false,
        // Real agy advertises system prompt appends under _meta.
        agentCapabilities: {
          _meta: { antigravity: { systemPrompt: { append: true } } },
        },
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    systemPromptAppend = msg.params?._meta?.antigravity?.systemPrompt?.append;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId,
        models: {
          currentModelId: currentModel,
          availableModels,
        },
        availableCommands: initialAvailableCommands,
        configOptions: modelConfigOptions(),
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    currentModel = msg.params?.value ?? currentModel;
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { configOptions: modelConfigOptions() },
    });
    return;
  }

  if (msg.method === "session/cancel") {
    if (activeSlowTimer) {
      clearTimeout(activeSlowTimer);
      activeSlowTimer = null;
    }
    if (activePromptId !== null) {
      const cancelledId = activePromptId;
      activePromptId = null;
      send({
        jsonrpc: "2.0",
        id: cancelledId,
        result: { stopReason: "cancelled" },
      });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    void handlePrompt(msg.id, msg.params);
  }
});
