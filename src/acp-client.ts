import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { relative } from "node:path";
import { createInterface, type Interface } from "node:readline";

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_TURN_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CANCEL_GRACE_MS = 2_000;
const TERM_GRACE_MS = 1_000;
const KILL_GRACE_MS = 2_000;
export const MAX_OUTPUT_CHARS = 200_000;
const STREAM_PREVIEW_CHARS = 1_200;

/** Redact obvious credential shapes while preserving line structure. */
export function redactSecrets(text: string): string {
  return text
    .replace(/ya29\.[A-Za-z0-9._-]+/g, "ya29.<redacted>")
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, "AIza<redacted>")
    .replace(/sk-ant-[A-Za-z0-9_-]{10,}/g, "sk-ant-<redacted>")
    .replace(/sk-(?!ant-<redacted>)[A-Za-z0-9_-]{10,}/g, "sk-<redacted>")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer <redacted>")
    .replace(/oauth[^\s]*token[^\s]*/gi, "<redacted>");
}

/** Redact obvious credential shapes before showing any upstream text. */
export function sanitizeExcerpt(message: string, maxLength = 120): string {
  const oneLine = redactSecrets(message).replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, Math.max(0, maxLength - 3))}...`
    : oneLine;
}

function isAuthMessage(message: string): boolean {
  return /^authentication required|not logged in|unauthenticated|sign in required/i.test(
    message.trim(),
  );
}

type JsonRpcMessage = Record<string, unknown>;

export type AcpModelInfo = {
  id: string;
  name: string;
};

export type PermissionLocation = {
  path?: string;
  line?: number;
};

export type PermissionToolCall = {
  toolCallId?: string;
  title?: string;
  name?: string;
  kind?: string;
  locations?: PermissionLocation[];
  rawInput?: unknown;
  content?: unknown;
};

export type PermissionOption = {
  optionId: string;
  name?: string;
  kind: string;
};

export type PermissionRequest = {
  sessionId: string;
  toolCall?: PermissionToolCall;
  options: PermissionOption[];
};

export type PermissionDecision =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export type PermissionHandler = (
  request: PermissionRequest,
) => Promise<PermissionDecision>;

export type DelegationPhase =
  | "starting"
  | "thinking"
  | "message"
  | "tool"
  | "permission"
  | "cancelling"
  | "finished";

export type DelegationActivity = {
  phase: DelegationPhase;
  text: string;
  model?: string;
  activities: string[];
  preview?: string;
};

export type DelegationResult = {
  text: string;
  stopReason: string;
  model?: string;
  modelId?: string;
  activities: string[];
  durationMs: number;
  /** Structured questions agy asked via its `ask_question` tool this turn. */
  questions: AgyQuestion[];
};

export type AgyQuestion = {
  id: string;
  question: string;
  options: string[];
  multiSelect: boolean;
};

/**
 * Appended to agy's system prompt so it asks through `ask_question` (which
 * Pi shows in its question panel) instead of writing questions as prose.
 * Without it agy only uses the tool for commands like /grill.
 */
export const AGY_QUESTION_INSTRUCTIONS =
  "When you need information, preferences, or decisions from the user, ask with the ask_question tool instead of writing the questions in your reply. Offer 2-4 options per question when sensible, recommended option first.";

/** Whether agy's `initialize` result advertises `_meta.antigravity.systemPrompt.append`. */
export function supportsSystemPromptAppend(initializeResult: unknown): boolean {
  const meta = (
    initializeResult as
      | {
          agentCapabilities?: {
            _meta?: { antigravity?: { systemPrompt?: { append?: unknown } } };
          };
        }
      | undefined
  )?.agentCapabilities?._meta?.antigravity?.systemPrompt;
  return meta?.append === true;
}

/** Parse the `questions` payload of an agy `ask_question` tool call. */
export function parseAskQuestions(
  toolCallId: string,
  payload: unknown,
): AgyQuestion[] {
  if (!Array.isArray(payload)) return [];
  const questions: AgyQuestion[] = [];
  payload.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;
    const record = entry as Record<string, unknown>;
    if (typeof record.question !== "string" || !record.question.trim()) return;
    const options = Array.isArray(record.options)
      ? record.options
          .filter((option): option is string => typeof option === "string")
          .map((option) => sanitizeExcerpt(option, 300))
          .filter(Boolean)
      : [];
    questions.push({
      id: `${toolCallId}:${index}`,
      question: sanitizeExcerpt(record.question, 500),
      options,
      multiSelect:
        record.is_multi_select === true || record.multiSelect === true,
    });
  });
  return questions;
}

/** Format the user's answers as the follow-up prompt sent back to agy. */
export function formatQuestionAnswers(
  answers: Array<{ question: string; answer: string }>,
): string {
  const lines = [ANSWERS_HEADING];
  answers.forEach(({ question, answer }, index) => {
    lines.push(`${index + 1}. ${question}`);
    // Typed answers may span lines; indent continuations under "Answer:".
    lines.push(`   Answer: ${answer.replace(/\r?\n/g, "\n           ")}`);
  });
  return lines.join("\n");
}

const ANSWERS_HEADING = "Answers to your questions:";

/**
 * Parse a prompt built by {@link formatQuestionAnswers} (optionally followed by
 * a blank line and a note) back into question/answer pairs, for display.
 * Returns undefined for any other task text.
 */
export function parseQuestionAnswers(
  task: string,
):
  | { answers: Array<{ question: string; answer: string }>; note?: string }
  | undefined {
  if (!task.startsWith(`${ANSWERS_HEADING}\n`)) return undefined;
  const [body = "", ...rest] = task
    .slice(ANSWERS_HEADING.length + 1)
    .split("\n\n");
  const answers: Array<{ question: string; answer: string }> = [];
  for (const line of body.split("\n")) {
    const question = /^\d+\. (.*)$/.exec(line);
    const answer = /^ {3}Answer: (.*)$/.exec(line);
    const last = answers[answers.length - 1];
    if (question) answers.push({ question: question[1] ?? "", answer: "" });
    else if (answer && last) last.answer = answer[1] ?? "";
    else if (last && line.startsWith("           ")) {
      last.answer += `\n${line.slice(11)}`;
    } else return undefined;
  }
  if (answers.length === 0) return undefined;
  const note = rest.join("\n\n").trim();
  return note ? { answers, note } : { answers };
}

export type ActivityHandler = (activity: DelegationActivity) => void;

export type AgyAcpSessionOptions = {
  command?: string;
  args?: string[];
  startupTimeoutMs?: number;
  turnTimeoutMs?: number;
  cancelGraceMs?: number;
};

export type RunTurnOptions = {
  model?: string;
  signal?: AbortSignal;
  onPermission: PermissionHandler;
  onActivity?: ActivityHandler;
};

export function formatStopReason(reason: string): string {
  switch (reason) {
    case "end_turn":
      return "Turn ended normally";
    case "max_tokens":
      return "Output limit reached";
    case "max_turn_requests":
      return "Request limit reached";
    case "refusal":
      return "Agent declined to continue";
    case "cancelled":
      return "Turn was cancelled";
    default:
      return "Unknown stop reason";
  }
}

function shortenLocationPath(filePath: string, cwd: string): string {
  const rel = relative(cwd, filePath);
  if (rel && !rel.startsWith("..") && !rel.startsWith("/")) return rel;
  return filePath;
}

function extractInputSummary(
  rawInput: unknown,
  cwd: string,
): string | undefined {
  if (typeof rawInput === "string") {
    const trimmed = sanitizeExcerpt(rawInput, 140);
    return trimmed || undefined;
  }
  if (!rawInput || typeof rawInput !== "object" || Array.isArray(rawInput)) {
    return undefined;
  }
  const record = rawInput as Record<string, unknown>;
  for (const key of ["command", "cmd", "script"]) {
    if (typeof record[key] === "string" && record[key].trim()) {
      return `$ ${sanitizeExcerpt(record[key], 140)}`;
    }
  }
  for (const key of ["path", "file_path", "filePath", "target", "url"]) {
    if (typeof record[key] === "string" && record[key].trim()) {
      const value = record[key];
      const formatted = key === "url" ? value : shortenLocationPath(value, cwd);
      return sanitizeExcerpt(formatted, 140);
    }
  }
  try {
    const serialized = JSON.stringify(record);
    if (serialized && serialized !== "{}") {
      return sanitizeExcerpt(serialized, 140);
    }
  } catch {
    /* ignore unserializable rawInput */
  }
  return undefined;
}

/** Extract a human-readable title and action detail from an ACP permission request. */
export function formatPermissionDetails(
  request: PermissionRequest,
  cwd: string,
): { title: string; detail?: string } {
  const toolCall = request.toolCall;
  const title = sanitizeExcerpt(
    toolCall?.title ??
      toolCall?.name ??
      toolCall?.kind ??
      "Antigravity agent action",
    96,
  );
  const details: string[] = [];

  if (Array.isArray(toolCall?.locations) && toolCall.locations.length > 0) {
    const formattedPaths = toolCall.locations
      .filter((loc): loc is PermissionLocation & { path: string } =>
        Boolean(loc?.path),
      )
      .slice(0, 3)
      .map((loc) => {
        const shortened = shortenLocationPath(loc.path, cwd);
        return typeof loc.line === "number"
          ? `${shortened}:${loc.line}`
          : shortened;
      });
    if (formattedPaths.length > 0) {
      details.push(formattedPaths.join(", "));
    }
  }

  const inputSummary = extractInputSummary(toolCall?.rawInput, cwd);
  if (inputSummary && !title.includes(inputSummary)) {
    details.push(inputSummary);
  }

  const uniqueDetails = [...new Set(details)].filter((d) => d && d !== title);
  return {
    title,
    detail:
      uniqueDetails.length > 0
        ? sanitizeExcerpt(uniqueDetails.join(" · "), 160)
        : undefined,
  };
}

export class AgyAcpError extends Error {
  readonly cancelled: boolean;

  constructor(message: string, options?: { cancelled?: boolean }) {
    super(message);
    this.name = "AgyAcpError";
    this.cancelled = options?.cancelled ?? false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown ACP failure";
}

function safeError(message: string): AgyAcpError {
  if (/ENOENT|spawn/i.test(message))
    return new AgyAcpError(
      "Antigravity CLI (agy) was not found on PATH. Install it from https://antigravity.google/docs/install?tab=cli and run 'agy acp --login'.",
    );
  if (isAuthMessage(message))
    return new AgyAcpError(
      "Antigravity sign-in required. Run 'agy acp --login' in your terminal, then retry.",
    );
  return new AgyAcpError(`Antigravity ACP failed: ${sanitizeExcerpt(message)}`);
}

type PendingRequest = {
  resolve: (value: JsonRpcMessage) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
  remainingMs?: number;
  timerStartedAt?: number;
  pausable: boolean;
  method: string;
};

type SessionNewResult = {
  sessionId?: string;
  configOptions?: Array<{
    id: string;
    currentValue?: string;
    options?: Array<{ value: string; name?: string }>;
  }>;
  models?: {
    currentModelId?: string;
    availableModels?: Array<{ modelId: string; name?: string }>;
  };
};

export class AgyAcpSession {
  private readonly cwd: string;
  private readonly command: string;
  private readonly args: string[];
  private readonly startupTimeoutMs: number;
  private readonly turnTimeoutMs: number;
  private readonly cancelGraceMs: number;

  private child: ChildProcessWithoutNullStreams | undefined;
  private lines: Interface | undefined;
  private exitPromise: Promise<void> | undefined;
  private closed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  private sessionId: string | undefined;
  private selectedModelId: string | undefined;
  private modelName: string | undefined;
  private hasModelConfig = false;
  private availableModels: AcpModelInfo[] = [];

  // Active turn state
  private turnActive = false;
  private currentPermissionHandler: PermissionHandler | undefined;
  private currentActivityHandler: ActivityHandler | undefined;
  private output = "";
  private outputTruncated = false;
  private activities: string[] = [];
  private readonly toolLabels = new Map<string, string>();
  private readonly finalizedTools = new Set<string>();
  private readonly questions = new Map<string, AgyQuestion[]>();
  /**
   * ask_question calls already returned to the caller. agy replays the previous
   * round's call (same toolCallId) when it receives the answers, so it must not
   * be surfaced again. Kept for the life of the ACP session.
   */
  private readonly answeredQuestionCalls = new Set<string>();
  private thoughtStartedAt: number | undefined;
  private permissionDepth = 0;

  constructor(cwd: string, options: AgyAcpSessionOptions = {}) {
    this.cwd = cwd;
    this.command = options.command ?? "agy";
    this.args = options.args ?? [
      "acp",
      "--disable-telemetry",
      "--process-per-session",
    ];
    this.startupTimeoutMs =
      options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS;
    this.turnTimeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    this.cancelGraceMs = options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
  }

  isActive(): boolean {
    return (
      !this.closed &&
      this.child !== undefined &&
      this.child.exitCode === null &&
      this.sessionId !== undefined
    );
  }

  isRunningTurn(): boolean {
    return this.turnActive;
  }

  getModelId(): string | undefined {
    return this.selectedModelId;
  }

  getModelName(): string | undefined {
    return this.modelName ?? this.selectedModelId;
  }

  getAvailableModels(): AcpModelInfo[] {
    return [...this.availableModels];
  }

  async ensureConnected(
    onActivity?: ActivityHandler,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.isActive()) return;
    if (signal?.aborted) {
      throw new AgyAcpError("Antigravity delegation was cancelled.", {
        cancelled: true,
      });
    }

    // Reset any dead process state before starting fresh.
    if (this.child || this.closed) {
      await this.close();
      this.closed = false;
    }

    const previousHandler = this.currentActivityHandler;
    if (onActivity) this.currentActivityHandler = onActivity;
    this.emit("starting", "Starting ACP session");

    const onAbort = () => {
      void this.close();
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      this.startProcess();
      const initialized = await this.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "pi-antigravity", version: "0.1.0" },
        },
        this.startupTimeoutMs,
      );
      if (initialized.error) {
        throw new AgyAcpError("The installed agy does not support ACP v1.");
      }

      const created = await this.request(
        "session/new",
        {
          cwd: this.cwd,
          mcpServers: [],
          ...(supportsSystemPromptAppend(initialized.result)
            ? {
                _meta: {
                  antigravity: {
                    systemPrompt: { append: AGY_QUESTION_INSTRUCTIONS },
                  },
                },
              }
            : {}),
        },
        this.startupTimeoutMs,
      );
      if (created.error) throw this.remoteError(created.error);
      const result = created.result as SessionNewResult | undefined;
      if (!result?.sessionId) {
        throw new AgyAcpError("Antigravity ACP did not create a session.");
      }

      this.sessionId = result.sessionId;
      this.syncModelMetadata(result);
    } catch (error) {
      await this.close();
      if (signal?.aborted) {
        throw new AgyAcpError("Antigravity delegation was cancelled.", {
          cancelled: true,
        });
      }
      if (error instanceof AgyAcpError) throw error;
      throw safeError(errorMessage(error));
    } finally {
      signal?.removeEventListener("abort", onAbort);
      if (onActivity) this.currentActivityHandler = previousHandler;
    }
  }

  async setModel(
    modelId: string,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    await this.ensureConnected(undefined, signal);
    if (!this.sessionId) {
      throw new AgyAcpError("Antigravity ACP session is not initialized.");
    }
    if (!this.hasModelConfig) {
      throw new AgyAcpError(
        "This agy version does not expose model selection through ACP.",
      );
    }
    if (this.selectedModelId === modelId) {
      return this.getModelName();
    }

    const selected = await this.request(
      "session/set_config_option",
      {
        sessionId: this.sessionId,
        configId: "model",
        value: modelId,
      },
      this.startupTimeoutMs,
    );
    if (selected.error) throw this.remoteError(selected.error);
    const config = selected.result as
      | Pick<SessionNewResult, "configOptions">
      | undefined;
    this.syncModelMetadata({
      configOptions: config?.configOptions,
      models: {
        currentModelId:
          config?.configOptions?.find((option) => option.id === "model")
            ?.currentValue ?? modelId,
      },
    });
    return this.getModelName();
  }

  async runTurn(
    task: string,
    options: RunTurnOptions,
  ): Promise<DelegationResult> {
    if (this.turnActive) {
      throw new AgyAcpError("An Antigravity delegation is already running.");
    }
    if (options.signal?.aborted) {
      throw new AgyAcpError("Antigravity delegation was cancelled.", {
        cancelled: true,
      });
    }

    const startedAt = Date.now();
    this.turnActive = true;
    this.currentPermissionHandler = options.onPermission;
    this.currentActivityHandler = options.onActivity;
    this.output = "";
    this.outputTruncated = false;
    this.activities = [];
    this.toolLabels.clear();
    this.finalizedTools.clear();
    this.questions.clear();
    this.thoughtStartedAt = undefined;
    this.permissionDepth = 0;

    let cancelGraceTimer: NodeJS.Timeout | undefined;
    const onAbort = () => {
      this.emit("cancelling", "Cancelling");
      if (this.sessionId) {
        this.notify("session/cancel", { sessionId: this.sessionId });
      }
      cancelGraceTimer = setTimeout(() => {
        void this.close();
      }, this.cancelGraceMs);
      cancelGraceTimer.unref();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      await this.ensureConnected(options.onActivity, options.signal);
      if (options.model && options.model !== this.selectedModelId) {
        await this.setModel(options.model, options.signal);
      }
      if (!this.sessionId) {
        throw new AgyAcpError("Antigravity ACP session is not initialized.");
      }

      this.emit("thinking", "Thinking");
      const response = await this.request(
        "session/prompt",
        {
          sessionId: this.sessionId,
          prompt: [{ type: "text", text: task }],
        },
        this.turnTimeoutMs,
        true,
      );
      if (cancelGraceTimer !== undefined) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }
      if (response.error) throw this.remoteError(response.error);

      const stopReason = String(
        (response.result as { stopReason?: unknown } | undefined)?.stopReason ??
          "unknown",
      );
      this.finishThought();

      if (options.signal?.aborted || stopReason === "cancelled") {
        throw new AgyAcpError("Antigravity delegation was cancelled.", {
          cancelled: true,
        });
      }

      this.emit("finished", formatStopReason(stopReason));
      for (const callId of this.questions.keys()) {
        this.answeredQuestionCalls.add(callId);
      }
      const text = this.outputTruncated
        ? `${this.output.trim()}\n\n[Antigravity response truncated at ${MAX_OUTPUT_CHARS} characters]`
        : this.output.trim();
      return {
        text,
        stopReason,
        model: this.getModelName(),
        modelId: this.selectedModelId,
        activities: [...this.activities],
        durationMs: Date.now() - startedAt,
        questions: [...this.questions.values()].flat(),
      };
    } catch (error) {
      if (cancelGraceTimer !== undefined) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }
      if (options.signal?.aborted) {
        throw new AgyAcpError("Antigravity delegation was cancelled.", {
          cancelled: true,
        });
      }
      if (error instanceof AgyAcpError) throw error;
      throw safeError(errorMessage(error));
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      if (cancelGraceTimer !== undefined) clearTimeout(cancelGraceTimer);
      this.turnActive = false;
      this.currentPermissionHandler = undefined;
      this.currentActivityHandler = undefined;
      this.permissionDepth = 0;
    }
  }

  async close(): Promise<void> {
    if (this.closed && !this.child) return;
    this.closed = true;
    for (const waiter of this.pending.values()) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.reject(new AgyAcpError("Antigravity ACP closed."));
    }
    this.pending.clear();

    const child = this.child;
    const exitPromise = this.exitPromise;
    this.child = undefined;
    this.exitPromise = undefined;
    this.sessionId = undefined;
    this.answeredQuestionCalls.clear();
    this.lines?.close();
    this.lines = undefined;

    if (!child || child.exitCode !== null) return;

    if (this.turnActive && this.sessionId) {
      try {
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } })}\n`,
        );
      } catch {
        /* cleanup continues */
      }
    }

    this.killChild(child, "SIGTERM");
    await this.waitForExit(exitPromise, TERM_GRACE_MS);

    if (child.exitCode === null) {
      this.killChild(child, "SIGKILL");
      await this.waitForExit(exitPromise, KILL_GRACE_MS);
    }
  }

  private startProcess(): void {
    if (this.child) return;
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(this.command, this.args, {
        cwd: this.cwd,
        stdio: ["pipe", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsHide: true,
        env: { ...process.env },
      });
    } catch (error) {
      throw safeError(errorMessage(error));
    }

    this.child = child;
    this.exitPromise = new Promise<void>((resolve) => {
      child.once("exit", () => resolve());
      child.once("error", () => resolve());
    });

    // Drain stderr so child never blocks on a full pipe buffer.
    child.stderr.resume();

    this.lines = createInterface({ input: child.stdout });
    this.lines.on("line", (line) => this.receive(line));
    child.on("error", (error) => {
      this.sessionId = undefined;
      this.failAll(safeError(error.message));
    });
    child.on("close", () => {
      this.sessionId = undefined;
      this.child = undefined;
      this.failAll(
        new AgyAcpError("Antigravity ACP process exited unexpectedly."),
      );
    });
  }

  private syncModelMetadata(result: SessionNewResult): void {
    const modelConfig = result.configOptions?.find(
      (option) => option.id === "model",
    );
    if (modelConfig) this.hasModelConfig = true;

    const merged = new Map<string, AcpModelInfo>();
    for (const existing of this.availableModels) {
      merged.set(existing.id, existing);
    }
    for (const model of result.models?.availableModels ?? []) {
      if (model.modelId) {
        merged.set(model.modelId, {
          id: model.modelId,
          name: model.name ?? model.modelId,
        });
      }
    }
    for (const choice of modelConfig?.options ?? []) {
      if (choice.value) {
        merged.set(choice.value, {
          id: choice.value,
          name: choice.name ?? merged.get(choice.value)?.name ?? choice.value,
        });
      }
    }
    if (merged.size > 0) {
      this.availableModels = [...merged.values()];
    }

    const currentId =
      modelConfig?.currentValue ?? result.models?.currentModelId;
    if (currentId) {
      this.selectedModelId = currentId;
    }
    if (this.selectedModelId) {
      this.modelName =
        this.availableModels.find((m) => m.id === this.selectedModelId)?.name ??
        this.selectedModelId;
    }
  }

  private receive(line: string): void {
    if (!line.trim()) return;
    let message: JsonRpcMessage;
    try {
      const parsed: unknown = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }
      message = parsed as JsonRpcMessage;
    } catch {
      this.failAll(new AgyAcpError("Antigravity ACP sent malformed JSON."));
      return;
    }

    if (
      typeof message.id === "number" &&
      ("result" in message || "error" in message)
    ) {
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.resolve(message);
      return;
    }

    if (message.method === "session/request_permission") {
      const request = message.params as PermissionRequest;
      const { title } = formatPermissionDetails(request, this.cwd);
      this.emit("permission", title);
      void this.handlePermission(message);
      return;
    }

    if (message.method === "session/update") {
      const params = message.params as
        | {
            update?: {
              sessionUpdate?: string;
              content?: { type?: string; text?: string };
            };
          }
        | undefined;
      const update = params?.update;
      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text"
      ) {
        this.finishThought();
        const chunk = update.content.text ?? "";
        if (this.output.length + chunk.length > MAX_OUTPUT_CHARS) {
          this.output += chunk.slice(0, MAX_OUTPUT_CHARS - this.output.length);
          this.outputTruncated = true;
        } else {
          this.output += chunk;
        }
        this.emit("message", "Responding");
      } else if (update?.sessionUpdate === "agent_thought_chunk") {
        this.thoughtStartedAt ??= Date.now();
        this.emit("thinking", "Thinking");
      } else if (
        update?.sessionUpdate === "tool_call" ||
        update?.sessionUpdate === "tool_call_update"
      ) {
        this.finishThought();
        const tool = update as {
          toolCallId?: string;
          title?: string;
          name?: string;
          kind?: string;
          status?: string;
          args?: { questions?: unknown };
          rawInput?: { questions?: unknown };
        };
        const isQuestion = tool.name === "ask_question";
        if (
          isQuestion &&
          tool.toolCallId &&
          !this.answeredQuestionCalls.has(tool.toolCallId)
        ) {
          const parsed = parseAskQuestions(
            tool.toolCallId,
            tool.args?.questions ?? tool.rawInput?.questions,
          );
          if (parsed.length > 0) this.questions.set(tool.toolCallId, parsed);
        }
        const label = isQuestion
          ? "Asking questions"
          : sanitizeExcerpt(
              tool.title ?? tool.name ?? tool.kind ?? "agent tool",
              88,
            );
        if (tool.toolCallId && !this.toolLabels.has(tool.toolCallId)) {
          this.toolLabels.set(tool.toolCallId, label);
        }
        const resolvedLabel = tool.toolCallId
          ? (this.toolLabels.get(tool.toolCallId) ?? label)
          : label;
        const status = tool.status ?? "pending";
        const verb =
          status === "completed"
            ? "Completed"
            : status === "failed"
              ? "Failed"
              : status === "in_progress"
                ? "Running"
                : "Queued";
        if (
          (status === "completed" || status === "failed") &&
          tool.toolCallId &&
          !this.finalizedTools.has(tool.toolCallId)
        ) {
          this.finalizedTools.add(tool.toolCallId);
          this.activities.push(`● ${verb} (${resolvedLabel})`);
        }
        this.emit("tool", `${verb}: ${resolvedLabel}`);
      }
    }
  }

  private finishThought(): void {
    if (this.thoughtStartedAt === undefined) return;
    const seconds = ((Date.now() - this.thoughtStartedAt) / 1000).toFixed(1);
    this.activities.push(`○ Thought for ${seconds}s`);
    this.thoughtStartedAt = undefined;
  }

  private emit(phase: DelegationPhase, text: string): void {
    const preview =
      this.output.length > 0
        ? this.output.slice(-STREAM_PREVIEW_CHARS)
        : undefined;
    this.currentActivityHandler?.({
      phase,
      text,
      model: this.getModelName(),
      activities: [...this.activities],
      preview,
    });
  }

  private pauseTurnTimers(): void {
    this.permissionDepth += 1;
    if (this.permissionDepth !== 1) return;
    const now = Date.now();
    for (const waiter of this.pending.values()) {
      if (!waiter.pausable || waiter.timer === undefined) continue;
      clearTimeout(waiter.timer);
      waiter.timer = undefined;
      const elapsed =
        waiter.timerStartedAt !== undefined ? now - waiter.timerStartedAt : 0;
      waiter.remainingMs = Math.max(
        1_000,
        (waiter.remainingMs ?? this.turnTimeoutMs) - elapsed,
      );
    }
  }

  private resumeTurnTimers(): void {
    this.permissionDepth = Math.max(0, this.permissionDepth - 1);
    if (this.permissionDepth !== 0) return;
    for (const [id, waiter] of this.pending.entries()) {
      if (!waiter.pausable || waiter.timer !== undefined) continue;
      const remaining = waiter.remainingMs ?? this.turnTimeoutMs;
      waiter.timerStartedAt = Date.now();
      waiter.timer = setTimeout(() => {
        this.pending.delete(id);
        waiter.reject(
          new AgyAcpError(`Antigravity ACP timed out during ${waiter.method}.`),
        );
      }, remaining);
      waiter.timer.unref();
    }
  }

  private async handlePermission(message: JsonRpcMessage): Promise<void> {
    const request = message.params as PermissionRequest;
    this.pauseTurnTimers();
    let decision: PermissionDecision = { outcome: "cancelled" };
    try {
      if (this.currentPermissionHandler) {
        decision = await this.currentPermissionHandler(request);
      }
    } catch {
      decision = { outcome: "cancelled" };
    } finally {
      this.resumeTurnTimers();
    }
    this.respond(message.id, { outcome: decision });
  }

  private request(
    method: string,
    params: unknown,
    timeoutMs: number,
    pausable = false,
  ): Promise<JsonRpcMessage> {
    if (!this.child || this.closed) {
      return Promise.reject(new AgyAcpError("Antigravity ACP is not running."));
    }
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const waiter: PendingRequest = {
        resolve,
        reject,
        remainingMs: timeoutMs,
        timerStartedAt: Date.now(),
        pausable,
        method,
      };
      waiter.timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AgyAcpError(`Antigravity ACP timed out during ${method}.`));
      }, timeoutMs);
      waiter.timer.unref();
      this.pending.set(id, waiter);
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: unknown): void {
    if (!this.closed) this.write({ jsonrpc: "2.0", method, params });
  }

  private respond(id: unknown, result: unknown): void {
    if (typeof id === "number" || typeof id === "string") {
      this.write({ jsonrpc: "2.0", id, result });
    }
  }

  private write(message: JsonRpcMessage): void {
    if (!this.child || this.closed) return;
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  private remoteError(error: unknown): AgyAcpError {
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : "unknown";
    const message =
      error && typeof error === "object" && "message" in error
        ? String(error.message)
        : "request failed";
    if (code === "-32000" || isAuthMessage(message)) {
      return new AgyAcpError(
        "Antigravity sign-in required. Run 'agy acp --login' in your terminal, then retry.",
      );
    }
    return new AgyAcpError(
      `Antigravity ACP request failed (${code}): ${sanitizeExcerpt(message)}`,
    );
  }

  private failAll(error: Error): void {
    for (const waiter of this.pending.values()) {
      if (waiter.timer !== undefined) clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    this.pending.clear();
  }

  private killChild(
    child: ChildProcessWithoutNullStreams,
    signal: NodeJS.Signals,
  ): void {
    if (process.platform === "win32") {
      child.kill();
      return;
    }
    try {
      if (child.pid === undefined) throw new Error("missing child pid");
      process.kill(-child.pid, signal);
    } catch {
      child.kill(signal);
    }
  }

  private async waitForExit(
    exitPromise: Promise<void> | undefined,
    timeoutMs: number,
  ): Promise<void> {
    if (!exitPromise) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      exitPromise,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    if (timer !== undefined) clearTimeout(timer);
  }
}
