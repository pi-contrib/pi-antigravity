import {
  type AgentQuestion,
  createAgentExtension,
  type DelegationContext,
  type PlanArtifactInput,
  promptPermissionSelect,
  question,
} from "@pi-contrib/pi-agent";
import {
  AgyAcpSession,
  type AgyAcpSessionOptions,
  type AgyQuestion,
  formatPermissionDetails,
  formatStopReason,
  type PermissionDecision,
  type PermissionOption,
  type PermissionRequest,
} from "./acp-client.ts";

export const CUSTOM_MESSAGE_TYPE = "agy-delegation";

export const AGY_SKIP_ANSWER = "No preference, use your recommendation.";
export const AGY_FINISHED_NOTE =
  "The user finished the questions early. Do not ask any more questions; proceed using your recommendations for anything left unanswered.";
export const QUESTIONS_DISMISSED_NOTE =
  "[The user dismissed Antigravity's questions. Do not answer them on the user's behalf; ask the user how to proceed.]";

/** Disambiguate ACP permission option labels so selection always maps to the exact optionId. */
export function buildPermissionChoices(
  options: PermissionOption[],
): Array<{ label: string; optionId: string }> {
  const counts = new Map<string, number>();
  for (const option of options) {
    const base = option.name?.trim() || option.optionId;
    counts.set(base, (counts.get(base) ?? 0) + 1);
  }
  return options.map((option) => {
    const base = option.name?.trim() || option.optionId;
    const label =
      (counts.get(base) ?? 0) > 1 ? `${base} (${option.optionId})` : base;
    return { label, optionId: option.optionId };
  });
}

function toAgentQuestions(questions: AgyQuestion[]): AgentQuestion[] {
  return questions.map((item) => ({
    id: item.id,
    question: item.question,
    options: item.options.map((label) => ({ label })),
    multiSelect: item.multiSelect,
    allowOther: true,
  }));
}

async function handlePermissionPrompt(
  request: PermissionRequest,
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
  readOnly: boolean,
): Promise<PermissionDecision> {
  const { title, detail } = formatPermissionDetails(request, ctx.cwd);
  const choices = buildPermissionChoices(request.options).map((choice) => ({
    label: choice.label,
    decision: { outcome: "selected", optionId: choice.optionId } as const,
  }));
  return promptPermissionSelect<PermissionDecision>(ctx, {
    title: `Antigravity permission: ${title}`,
    detail,
    choices,
    signal,
    readOnly,
    onAborted: { outcome: "cancelled" },
    onDenied: { outcome: "cancelled" },
  });
}

type AgyState = {
  readOnly: boolean;
  shareContext: boolean;
};

export function createAgyExtension(sessionOptions: AgyAcpSessionOptions = {}) {
  return createAgentExtension<AgyAcpSession, AgyState>({
    name: "Antigravity",
    commandName: "agy",
    commandDescription: "Delegate a task to the Antigravity CLI agent (agy)",
    customMessageType: CUSTOM_MESSAGE_TYPE,
    contextTagName: "antigravity_delegation",
    useStopReasonField: true,
    tool: {
      name: "agy",
      label: "Antigravity (agy)",
      description:
        "Delegate a task to the signed-in Antigravity CLI agent (agy) over ACP. Antigravity owns its internal session and tools, and Pi shows its permission requests.",
      promptSnippet:
        "Delegate a task to the Antigravity CLI agent (agy) when explicitly requested by the user",
      promptGuidelines: [
        "Only call agy when the user explicitly asks to consult, ask, or delegate to Antigravity or agy; do not invoke it proactively during normal coding turns.",
      ],
      taskDescription: "The task to delegate to the Antigravity agent (agy).",
      modelDescription: "Optional ACP model ID override for this session.",
      readOnlyDescription:
        "Auto-deny edit and command permission prompts without interrupting the user. Recommended for read-only reviews.",
      newSessionDescription:
        "Reset the warm Antigravity ACP session before running this task.",
      contextDescription:
        "Share the recent Pi conversation with Antigravity as background (bounded and redacted). Defaults to the sticky /agy context setting.",
    },
    createInitialState: () => ({ readOnly: false, shareContext: false }),
    createSession: (cwd) => new AgyAcpSession(cwd, sessionOptions),
    formatStatus: formatStopReason,
    commands: {
      getDiscoveredCommands(session) {
        return session.getAvailableCommands().map((cmd) => ({
          name: cmd.name,
          description: cmd.description,
          argumentHint: cmd.inputHint,
          input: cmd.hasInput ? "required" : "none",
        }));
      },
    },
    getInitialPanelMeta: (session, state) => ({
      startingText: "Starting ACP session",
      model: session.getModelName(),
      readOnly: state.readOnly,
    }),
    delegatePromptTitle: (state) =>
      state.readOnly
        ? "Delegate read-only task to Antigravity:"
        : "Delegate task to Antigravity:",
    describeStatus: ({ activeSession, state }) =>
      [
        "Antigravity",
        activeSession?.getModelName(),
        state.readOnly ? "Read-only" : undefined,
        state.shareContext ? "+Pi context" : undefined,
        activeSession ? "active session" : "idle",
      ]
        .filter(Boolean)
        .join(" · "),
    postTurnQuestions: {
      skipAnswer: AGY_SKIP_ANSWER,
      finishedNote: AGY_FINISHED_NOTE,
      dismissedNote: QUESTIONS_DISMISSED_NOTE,
      skipLabel: "Skip (let Antigravity decide)",
      finishLabel: "Finish questions",
      blockedMessage: "Antigravity is waiting for your answers",
    },
    async runTurn({
      session,
      state,
      prompt,
      task,
      roundIndex,
      source,
      params,
      ctx,
      signal,
      onActivity,
    }) {
      const readOnly =
        source === "tool"
          ? (params?.readOnly ?? state.readOnly)
          : state.readOnly;
      const result = await session.runTurn(prompt, {
        model: roundIndex === 0 ? params?.model : undefined,
        signal,
        onPermission: (request) =>
          handlePermissionPrompt(request, ctx, signal, readOnly),
        onActivity: onActivity
          ? (activity) => onActivity({ ...activity, readOnly })
          : undefined,
      });
      const isPlanTask = /^\/plan(?:\s|$)/i.test(task.trimStart());
      const planArtifacts: PlanArtifactInput[] | undefined =
        result.artifactPaths.length > 0
          ? result.artifactPaths.map((sourcePath) => ({
              kind: "file" as const,
              sourcePath,
            }))
          : isPlanTask && result.questions.length === 0 && result.text.trim()
            ? [{ kind: "inline" as const, content: result.text }]
            : undefined;
      return {
        text: result.text,
        status: result.stopReason,
        model: result.model,
        modelId: result.modelId,
        activities: result.activities,
        durationMs: result.durationMs,
        readOnly,
        questions: toAgentQuestions(result.questions),
        planArtifacts,
      };
    },
    settings: {
      title: "Antigravity settings",
      description: "Sticky for this Pi session · defaults for the agy tool",
      blockedMessage: "Configuring Antigravity settings",
      buildFields(session, state) {
        const models = session.getAvailableModels();
        const hasModels = models.length > 0;
        return {
          model: question.select({
            prompt: "Model",
            description:
              "Model for this Antigravity session, as reported live by agy over ACP.",
            options: hasModels
              ? models.map((model) => ({
                  value: model.id,
                  label: model.name,
                  description: model.name !== model.id ? model.id : undefined,
                }))
              : [{ value: "", label: "Default" }],
            default: session.getModelId() ?? models[0]?.id ?? "",
            when: () => hasModels,
          }),
          permissions: question.select({
            prompt: "Permissions",
            description:
              "Ask shows permission prompts in Pi; Read-only auto-denies edits and commands.",
            options: [
              { value: "ask", label: "Ask" },
              { value: "readOnly", label: "Read-only" },
            ],
            default: state.readOnly ? "readOnly" : "ask",
          }),
          shareContext: question.confirm({
            prompt: "Share Pi conversation",
            description:
              "Prepend the recent Pi conversation (bounded, redacted) to /agy tasks. The agy tool can override this per call.",
            yesLabel: "On",
            noLabel: "Off",
            default: state.shareContext,
          }),
        };
      },
      async applyValues({ values, session, state, signal, notifyError }) {
        state.readOnly = values.permissions === "readOnly";
        state.shareContext = Boolean(values.shareContext);
        const models = session.getAvailableModels();
        const selectedModel =
          typeof values.model === "string" ? values.model : undefined;
        if (
          models.length > 0 &&
          selectedModel &&
          selectedModel !== session.getModelId()
        ) {
          try {
            await session.setModel(selectedModel, signal);
          } catch (error) {
            notifyError(
              error instanceof Error
                ? error.message
                : "Failed to switch Antigravity model.",
            );
          }
        }
      },
    },
  });
}

export default createAgyExtension();
