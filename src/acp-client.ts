import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface, type Interface } from "node:readline";
import {
  AgentError,
  type DelegationActivity,
  type DelegationPhase,
  killChildGroup,
  redactSecrets,
  sanitizeExcerpt,
  shortenPath,
  waitForExit,
} from "@pi-contrib/pi-agent";

export {
  type DelegationActivity,
  type DelegationPhase,
  redactSecrets,
  sanitizeExcerpt,
};

const DEFAULT_STARTUP_TIMEOUT_MS = 15_000;
const DEFAULT_TURN_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_CANCEL_GRACE_MS = 2_000;
const TERM_GRACE_MS = 1_000;
const KILL_GRACE_MS = 2_000;
export const MAX_OUTPUT_CHARS = 200_000;
const STREAM_PREVIEW_CHARS = 1_200;

function readPackageVersion(): string {
  try {
    const raw = readFileSync(
      new URL("../package.json", import.meta.url),
      "utf8",
    );
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

export const CLIENT_VERSION = readPackageVersion();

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

export type AcpCommandInfo = {
  name: string;
  description?: string;
  hasInput: boolean;
  inputHint?: string;
};

/** Parse ACP `availableCommands` payloads from `session/new` or `available_commands_update`. */
export function parseAcpCommands(payload: unknown): AcpCommandInfo[] {
  if (!Array.isArray(payload)) return [];
  const commands: AcpCommandInfo[] = [];
  for (const entry of payload) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    if (typeof record.name !== "string") continue;
    const name = record.name.trim().replace(/^\/+/, "");
    if (!name) continue;
    const description =
      typeof record.description === "string"
        ? sanitizeExcerpt(record.description, 160) || undefined
        : undefined;
    const rawInput = record.input;
    const hasInput = rawInput !== undefined && rawInput !== null;
    const inputHint =
      rawInput &&
      typeof rawInput === "object" &&
      typeof (rawInput as Record<string, unknown>).hint === "string"
        ? sanitizeExcerpt(
            (rawInput as Record<string, unknown>).hint as string,
            80,
          ) || undefined
        : undefined;
    commands.push({ name, description, hasInput, inputHint });
  }
  return commands;
}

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

export type DelegationResult = {
  text: string;
  stopReason: string;
  model?: string;
  modelId?: string;
  activities: string[];
  durationMs: number;
  /** Structured questions agy asked via its `ask_question` tool this turn. */
  questions: AgyQuestion[];
  /** Out-of-repo Antigravity brain/<id>/*.md artifact paths observed or linked this turn. */
  artifactPaths: string[];
};

export function isAntigravityArtifactPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, "/").trim();
  return (
    /\/\.gemini\/[^/]+\/brain\/[^/]+\/[^/]+\.md$/i.test(normalized) ||
    /\/antigravity[^/]*\/brain\/[^/]+\/[^/]+\.md$/i.test(normalized)
  );
}

export function extractAntigravityArtifactPaths(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const seen = new Set<string>();
  const add = (raw: string) => {
    const cleaned = raw.trim();
    if (!cleaned || seen.has(cleaned) || !isAntigravityArtifactPath(cleaned)) {
      return;
    }
    seen.add(cleaned);
    found.push(cleaned);
  };

  const stripped = text.replace(
    /file:\/\/([^\s)"'<>#]+)(?:#[^\s)"'<>]*)?/g,
    (_full, raw: string) => {
      if (raw) {
        try {
          add(decodeURIComponent(raw));
        } catch {
          add(raw);
        }
      }
      return " ";
    },
  );

  for (const match of stripped.matchAll(
    /(?<![A-Za-z0-9_./~:-])(?:~|\/)[^\s)"'<>`]+?\.md(?![A-Za-z0-9_./-])/g,
  )) {
    if (match[0]) add(match[0]);
  }

  return found;
}

export type AgyQuestion = {
  id: string;
  question: string;
  options: string[];
  multiSelect: boolean;
};

/**
 * Appended to agy's system prompt so it asks through `ask_question` (which
 * Pi shows in its question panel) instead of writing questions as prose.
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

function extractInputSummary(
  rawInput: unknown,
  cwd: string,
): string | undefined {
  if (typeof rawInput === "string") {
    return sanitizeExcerpt(rawInput, 140) || undefined;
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
      const formatted = key === "url" ? value : shortenPath(value, cwd);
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
        const shortened = shortenPath(loc.path, cwd);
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

export class AgyAcpError extends AgentError {
  constructor(message: string, options?: { cancelled?: boolean }) {
    super(message, options);
    this.name = "AgyAcpError";
  }
}

function cancelledError(): AgyAcpError {
  return new AgyAcpError("Antigravity delegation was cancelled.", {
    cancelled: true,
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : "Unknown ACP failure";
}

function safeError(message: string): AgyAcpError {
  if (/ENOENT|spawn/i.test(message)) {
    return new AgyAcpError(
      "Antigravity CLI (agy) was not found on PATH. Install it from https://antigravity.google/docs/install?tab=cli and run 'agy acp --login'.",
    );
  }
  if (isAuthMessage(message)) {
    return new AgyAcpError(
      "Antigravity sign-in required. Run 'agy acp --login' in your terminal, then retry.",
    );
  }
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
  availableCommands?: unknown;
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
  private connectPromise: Promise<void> | undefined;
  private closed = false;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  private sessionId: string | undefined;
  private selectedModelId: string | undefined;
  private defaultModelId: string | undefined;
  private hasModelConfig = false;
  private availableModels: AcpModelInfo[] = [];
  private availableCommands: AcpCommandInfo[] = [];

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
  private readonly artifactPaths = new Set<string>();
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
    return this.getModelDisplayName(this.selectedModelId);
  }

  getDefaultModelId(): string | undefined {
    return this.defaultModelId;
  }

  getModelDisplayName(modelId: string | undefined): string | undefined {
    return (
      this.availableModels.find((model) => model.id === modelId)?.name ??
      modelId
    );
  }

  getAvailableModels(): AcpModelInfo[] {
    return [...this.availableModels];
  }

  getAvailableCommands(): AcpCommandInfo[] {
    return [...this.availableCommands];
  }

  async ensureConnected(
    onActivity?: ActivityHandler,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.isActive()) return;
    if (signal?.aborted) throw cancelledError();
    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }

    const connecting = this.connect(onActivity, signal);
    this.connectPromise = connecting;
    try {
      await connecting;
    } finally {
      if (this.connectPromise === connecting) {
        this.connectPromise = undefined;
      }
    }
  }

  private async connect(
    onActivity?: ActivityHandler,
    signal?: AbortSignal,
  ): Promise<void> {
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
          clientInfo: { name: "pi-antigravity", version: CLIENT_VERSION },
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
      this.selectedModelId = undefined;
      this.availableModels = [];
      this.hasModelConfig = false;
      this.syncModelMetadata(result);
      this.defaultModelId = this.selectedModelId;
      if (Array.isArray(result.availableCommands)) {
        this.availableCommands = parseAcpCommands(result.availableCommands);
      }
    } catch (error) {
      await this.close();
      if (signal?.aborted) throw cancelledError();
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
    if (options.signal?.aborted) throw cancelledError();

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
    this.artifactPaths.clear();
    this.thoughtStartedAt = undefined;
    this.permissionDepth = 0;

    let cancelGraceTimer: NodeJS.Timeout | undefined;
    const clearCancelTimer = () => {
      if (cancelGraceTimer !== undefined) {
        clearTimeout(cancelGraceTimer);
        cancelGraceTimer = undefined;
      }
    };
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
      clearCancelTimer();
      if (response.error) throw this.remoteError(response.error);

      const stopReason = String(
        (response.result as { stopReason?: unknown } | undefined)?.stopReason ??
          "unknown",
      );
      this.finishThought();

      if (options.signal?.aborted || stopReason === "cancelled") {
        throw cancelledError();
      }

      this.emit("finished", formatStopReason(stopReason));
      for (const callId of this.questions.keys()) {
        this.answeredQuestionCalls.add(callId);
      }
      const text = this.outputTruncated
        ? `${this.output.trim()}\n\n[Antigravity response truncated at ${MAX_OUTPUT_CHARS} characters]`
        : this.output.trim();
      const mergedArtifacts = new Set<string>(this.artifactPaths);
      for (const linked of extractAntigravityArtifactPaths(text)) {
        mergedArtifacts.add(linked);
      }
      return {
        text,
        stopReason,
        model: this.getModelName(),
        modelId: this.selectedModelId,
        activities: [...this.activities],
        durationMs: Date.now() - startedAt,
        questions: [...this.questions.values()].flat(),
        artifactPaths: [...mergedArtifacts],
      };
    } catch (error) {
      clearCancelTimer();
      if (options.signal?.aborted) throw cancelledError();
      if (error instanceof AgyAcpError) throw error;
      throw safeError(errorMessage(error));
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      clearCancelTimer();
      this.turnActive = false;
      this.currentPermissionHandler = undefined;
      this.currentActivityHandler = undefined;
      this.permissionDepth = 0;
    }
  }

  async close(): Promise<void> {
    if (this.closed && !this.child) return;
    this.closed = true;
    this.connectPromise = undefined;
    this.failAll(new AgyAcpError("Antigravity ACP closed."));

    const child = this.child;
    const exitPromise = this.exitPromise;
    const activeSessionId = this.sessionId;
    const wasTurnActive = this.turnActive;
    this.child = undefined;
    this.exitPromise = undefined;
    this.sessionId = undefined;
    this.availableCommands = [];
    this.answeredQuestionCalls.clear();
    this.lines?.close();
    this.lines = undefined;

    if (!child || child.exitCode !== null) return;

    if (wasTurnActive && activeSessionId) {
      try {
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: activeSessionId } })}\n`,
        );
      } catch {
        /* cleanup continues */
      }
    }

    killChildGroup(child, "SIGTERM");
    await waitForExit(exitPromise, TERM_GRACE_MS);

    if (child.exitCode === null) {
      killChildGroup(child, "SIGKILL");
      await waitForExit(exitPromise, KILL_GRACE_MS);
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

    // Guard against EPIPE if the child exits while a write is in flight.
    child.stdin.on("error", () => {});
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
      this.handleSessionUpdate(message.params);
    }
  }

  private handleSessionUpdate(rawParams: unknown): void {
    const update = (
      rawParams as
        | {
            update?: {
              sessionUpdate?: string;
              availableCommands?: unknown;
              content?: { type?: string; text?: string };
              toolCallId?: string;
              title?: string;
              name?: string;
              kind?: string;
              status?: string;
              locations?: Array<{ path?: string }>;
              args?: Record<string, unknown>;
              rawInput?: Record<string, unknown>;
            };
          }
        | undefined
    )?.update;
    if (!update) return;

    if (update.sessionUpdate === "available_commands_update") {
      this.availableCommands = parseAcpCommands(update.availableCommands);
      return;
    }

    if (
      update.sessionUpdate === "agent_message_chunk" &&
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
    } else if (update.sessionUpdate === "agent_thought_chunk") {
      this.thoughtStartedAt ??= Date.now();
      this.emit("thinking", "Thinking");
    } else if (
      update.sessionUpdate === "tool_call" ||
      update.sessionUpdate === "tool_call_update"
    ) {
      this.finishThought();
      const isQuestion = update.name === "ask_question";
      if (
        isQuestion &&
        update.toolCallId &&
        !this.answeredQuestionCalls.has(update.toolCallId)
      ) {
        const parsed = parseAskQuestions(
          update.toolCallId,
          update.args?.questions ?? update.rawInput?.questions,
        );
        if (parsed.length > 0) this.questions.set(update.toolCallId, parsed);
      }
      const isWriteTool =
        update.kind === "edit" ||
        /write|edit|create/i.test(update.name ?? "") ||
        /write|edit|create/i.test(update.title ?? "");
      if (isWriteTool) {
        this.collectArtifactToolPaths(update);
      }
      const label = isQuestion
        ? "Asking questions"
        : sanitizeExcerpt(
            update.title ?? update.name ?? update.kind ?? "agent tool",
            88,
          );
      if (update.toolCallId && !this.toolLabels.has(update.toolCallId)) {
        this.toolLabels.set(update.toolCallId, label);
      }
      const resolvedLabel = update.toolCallId
        ? (this.toolLabels.get(update.toolCallId) ?? label)
        : label;
      const status = update.status ?? "pending";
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
        update.toolCallId &&
        !this.finalizedTools.has(update.toolCallId)
      ) {
        this.finalizedTools.add(update.toolCallId);
        this.activities.push(`● ${verb} (${resolvedLabel})`);
      }
      this.emit("tool", `${verb}: ${resolvedLabel}`);
    }
  }

  private collectArtifactToolPaths(update: {
    locations?: Array<{ path?: string }>;
    args?: Record<string, unknown>;
    rawInput?: Record<string, unknown>;
  }): void {
    const candidates: string[] = [];
    for (const loc of update.locations ?? []) {
      if (typeof loc?.path === "string") candidates.push(loc.path);
    }
    const pathKeys = [
      "Path",
      "path",
      "file_path",
      "filePath",
      "targetFile",
      "TargetFile",
      "AbsolutePath",
    ];
    for (const source of [update.args, update.rawInput]) {
      if (!source || typeof source !== "object") continue;
      for (const key of pathKeys) {
        const value = source[key];
        if (typeof value === "string") candidates.push(value);
      }
    }
    for (const candidate of candidates) {
      if (isAntigravityArtifactPath(candidate)) {
        this.artifactPaths.add(candidate.trim());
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
    try {
      this.child.stdin.write(`${JSON.stringify(message)}\n`);
    } catch {
      /* child close/error handler rejects pending requests */
    }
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
}
