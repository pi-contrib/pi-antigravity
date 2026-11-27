import {
  type AgentToolUpdateCallback,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DynamicBorder,
  defineTool,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionToolContext,
  formatSize,
  getMarkdownTheme,
  type KeybindingsManager,
  type Theme,
  truncateHead,
  truncateToVisualLines,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  type Component,
  Container,
  Markdown,
  Spacer,
  Text,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { Type } from "typebox";
import {
  AgyAcpError,
  AgyAcpSession,
  type AgyAcpSessionOptions,
  type DelegationActivity,
  type DelegationResult,
  formatPermissionDetails,
  formatStopReason,
  type PermissionDecision,
  type PermissionOption,
  type PermissionRequest,
} from "./acp-client.ts";

export const CUSTOM_MESSAGE_TYPE = "agy-delegation";
const TOOL_PREVIEW_LINES = 15;
const LIVE_PREVIEW_LINES = 6;
const LIVE_ACTIVITY_LINES = 4;

const antigravityParameters = Type.Object({
  task: Type.String({
    description: "The task to delegate to the Antigravity agent (agy).",
  }),
  model: Type.Optional(
    Type.String({
      description: "Optional ACP model ID override for this session.",
    }),
  ),
  readOnly: Type.Optional(
    Type.Boolean({
      description:
        "Auto-deny edit and command permission prompts without interrupting the user. Recommended for read-only reviews.",
    }),
  ),
  newSession: Type.Optional(
    Type.Boolean({
      description:
        "Reset the warm Antigravity ACP session before running this task.",
    }),
  ),
});

type DelegationContext = Pick<
  ExtensionToolContext | ExtensionCommandContext,
  "cwd" | "ui" | "hasUI" | "signal" | "mode"
>;

export type AgyToolPartialDetails = {
  partial: true;
  phase: DelegationActivity["phase"];
  statusText: string;
  model?: string;
  activities: string[];
  preview?: string;
  readOnly?: boolean;
};

export type AgyDelegationDetails = {
  partial?: false;
  delegated: true;
  task: string;
  model?: string;
  stopReason?: string;
  activities: string[];
  responseText: string;
  durationMs?: number;
  readOnly?: boolean;
};

type AgyToolDetails = AgyToolPartialDetails | AgyDelegationDetails;

type ToolTimerState = {
  startedAt?: number;
  endedAt?: number;
  interval?: NodeJS.Timeout;
};

export function formatDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const totalSeconds = Math.floor(seconds);
  const minutes = Math.floor(totalSeconds / 60);
  const remainder = totalSeconds % 60;
  if (minutes < 60) return `${minutes}m ${remainder}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ${remainder}s`;
}

function formatCompactLine(text: string, maxLength = 100): string {
  const oneLine = text.replace(/\s+/g, " ").trim();
  return oneLine.length > maxLength
    ? `${oneLine.slice(0, Math.max(0, maxLength - 3))}...`
    : oneLine;
}

/** Build a safe, size-bounded string for Pi's LLM context. */
export function buildContextContent(
  task: string,
  result: Pick<DelegationResult, "text" | "model" | "stopReason">,
  readOnly: boolean,
): string {
  const attrs = [
    result.model ? `model="${result.model.replaceAll('"', "'")}"` : undefined,
    `stopReason="${result.stopReason}"`,
    readOnly ? 'readOnly="true"' : undefined,
  ]
    .filter(Boolean)
    .join(" ");
  const body =
    result.text || `(Antigravity: ${formatStopReason(result.stopReason)}.)`;
  const raw = `<antigravity_delegation ${attrs}>\nTask: ${task}\n\nResponse:\n${body}\n</antigravity_delegation>`;
  return truncateForLlm(raw);
}

export function truncateForLlm(text: string): string {
  const truncated = truncateHead(text, {
    maxBytes: DEFAULT_MAX_BYTES,
    maxLines: DEFAULT_MAX_LINES,
  });
  if (!truncated.truncated) return truncated.content;
  return `${truncated.content}\n\n[Output truncated: ${truncated.outputLines} of ${truncated.totalLines} lines (${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)})]`;
}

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

function delegationHeader(
  stopReason: string | undefined,
  failed: boolean,
): { icon: string; label: string; color: "success" | "warning" | "error" } {
  if (failed) return { icon: "✗", label: "Failed", color: "error" };
  if (stopReason === "refusal")
    return { icon: "✗", label: "Refused", color: "error" };
  if (stopReason === "cancelled")
    return { icon: "✗", label: "Cancelled", color: "error" };
  if (stopReason === "max_tokens" || stopReason === "max_turn_requests")
    return { icon: "◆", label: "Truncated", color: "warning" };
  if (stopReason === "end_turn")
    return { icon: "✓", label: "Completed", color: "success" };
  return { icon: "◆", label: "Finished", color: "warning" };
}

class MarkdownPreviewComponent implements Component {
  private readonly markdown: Markdown;
  private readonly maxVisualLines: number;
  private readonly formatHint: (hidden: number) => string;
  private cachedWidth: number | undefined;
  private cachedLines: string[] | undefined;

  constructor(
    text: string,
    theme: Theme,
    maxVisualLines: number,
    formatHint: (hidden: number) => string,
  ) {
    this.markdown = new Markdown(text, 0, 0, getMarkdownTheme(), {
      color: (value) => theme.fg("toolOutput", value),
    });
    this.maxVisualLines = maxVisualLines;
    this.formatHint = formatHint;
  }

  invalidate(): void {
    this.cachedWidth = undefined;
    this.cachedLines = undefined;
    this.markdown.invalidate();
  }

  render(width: number): string[] {
    if (this.cachedWidth === width && this.cachedLines) {
      return this.cachedLines;
    }
    const rendered = this.markdown.render(width);
    if (rendered.length <= this.maxVisualLines) {
      this.cachedWidth = width;
      this.cachedLines = [...rendered];
      return this.cachedLines;
    }
    const hidden = rendered.length - this.maxVisualLines;
    this.cachedWidth = width;
    this.cachedLines = [
      ...rendered.slice(0, this.maxVisualLines),
      truncateToWidth(this.formatHint(hidden), width),
    ];
    return this.cachedLines;
  }
}

class AgyLivePanel implements Component {
  private static readonly SPINNER = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"];
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly keybindings: KeybindingsManager;
  private readonly task: string;
  private readonly readOnly: boolean;
  private readonly onCancel: () => void;
  private readonly startedAt = Date.now();
  private readonly timer: NodeJS.Timeout;
  private readonly topBorder: DynamicBorder;
  private readonly bottomBorder: DynamicBorder;
  private frame = 0;
  private activity: DelegationActivity;

  constructor(
    tui: TUI,
    theme: Theme,
    keybindings: KeybindingsManager,
    task: string,
    readOnly: boolean,
    initialModel: string | undefined,
    onCancel: () => void,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.task = task;
    this.readOnly = readOnly;
    this.onCancel = onCancel;
    this.activity = {
      phase: "starting",
      text: "Starting ACP session",
      model: initialModel,
      activities: [],
    };
    const borderColor = (s: string) => theme.fg("accent", s);
    this.topBorder = new DynamicBorder(borderColor);
    this.bottomBorder = new DynamicBorder(borderColor);
    this.timer = setInterval(() => {
      this.frame += 1;
      this.tui.requestRender();
    }, 120);
    this.timer.unref();
  }

  update(activity: DelegationActivity): void {
    this.activity = activity;
    this.tui.requestRender();
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.cancel")) {
      this.onCancel();
    }
  }

  invalidate(): void {
    this.topBorder.invalidate();
    this.bottomBorder.invalidate();
  }

  dispose(): void {
    clearInterval(this.timer);
  }

  render(width: number): string[] {
    const innerWidth = Math.max(10, width - 2);
    const elapsed = formatDuration(Date.now() - this.startedAt);
    const isPermission = this.activity.phase === "permission";
    const isCancelling = this.activity.phase === "cancelling";
    const glyph = isPermission
      ? this.theme.fg("warning", "⚠")
      : this.theme.fg(
          isCancelling ? "dim" : "accent",
          AgyLivePanel.SPINNER[this.frame % AgyLivePanel.SPINNER.length],
        );

    const headerParts = [
      `${glyph} ${this.theme.bold(this.theme.fg("accent", "Antigravity"))}`,
    ];
    if (this.activity.model) {
      headerParts.push(this.theme.fg("text", this.activity.model));
    }
    if (this.readOnly) {
      headerParts.push(this.theme.fg("muted", "[read-only]"));
    }
    const phaseLabel = isPermission
      ? this.theme.fg("warning", `Waiting for approval: ${this.activity.text}`)
      : isCancelling
        ? this.theme.fg("dim", "Cancelling...")
        : this.theme.fg("muted", this.activity.text);
    headerParts.push(phaseLabel);
    headerParts.push(this.theme.fg("dim", elapsed));

    const lines: string[] = [
      ...this.topBorder.render(width),
      ` ${truncateToWidth(headerParts.join(this.theme.fg("dim", " · ")), innerWidth)}`,
      ` ${truncateToWidth(this.theme.fg("dim", `▸ ${formatCompactLine(this.task, innerWidth)}`), innerWidth)}`,
    ];

    const recentSteps = this.activity.activities.slice(-LIVE_ACTIVITY_LINES);
    if (recentSteps.length > 0) {
      lines.push("");
      for (const step of recentSteps) {
        lines.push(
          ` ${truncateToWidth(this.theme.fg("muted", step), innerWidth)}`,
        );
      }
    }

    const preview = this.activity.preview?.trim();
    if (preview) {
      lines.push("");
      const { visualLines } = truncateToVisualLines(
        preview,
        LIVE_PREVIEW_LINES,
        innerWidth,
        0,
        "end",
      );
      for (const line of visualLines) {
        lines.push(
          ` ${truncateToWidth(this.theme.fg("toolOutput", line), innerWidth)}`,
        );
      }
    }

    lines.push("");
    lines.push(
      ` ${truncateToWidth(this.theme.fg("dim", "esc to cancel"), innerWidth)}`,
    );
    lines.push(...this.bottomBorder.render(width));
    return lines;
  }
}

export class AgySessionManager {
  private readonly options: AgyAcpSessionOptions;
  private session: AgyAcpSession | undefined;
  private sessionCwd: string | undefined;

  constructor(options: AgyAcpSessionOptions = {}) {
    this.options = options;
  }

  getActiveSession(): AgyAcpSession | undefined {
    return this.session?.isActive() ? this.session : undefined;
  }

  async getOrCreate(cwd: string): Promise<AgyAcpSession> {
    if (this.session && this.sessionCwd === cwd) {
      return this.session;
    }
    await this.reset();
    this.session = new AgyAcpSession(cwd, this.options);
    this.sessionCwd = cwd;
    return this.session;
  }

  async reset(): Promise<void> {
    const existing = this.session;
    this.session = undefined;
    this.sessionCwd = undefined;
    if (existing) {
      await existing.close();
    }
  }
}

async function handlePermissionPrompt(
  request: PermissionRequest,
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
  readOnly: boolean,
): Promise<PermissionDecision> {
  if (
    readOnly ||
    !ctx.hasUI ||
    request.options.length === 0 ||
    signal?.aborted
  ) {
    return { outcome: "cancelled" };
  }
  const { title, detail } = formatPermissionDetails(request, ctx.cwd);
  const promptTitle = detail
    ? `Antigravity permission: ${title}\n${detail}`
    : `Antigravity permission: ${title}`;
  const choices = buildPermissionChoices(request.options);
  const selected = await ctx.ui.select(
    promptTitle,
    choices.map((choice) => choice.label),
    { signal, blockedKind: "permission" },
  );
  if (!selected) return { outcome: "cancelled" };
  const match = choices.find((choice) => choice.label === selected);
  return match
    ? { outcome: "selected", optionId: match.optionId }
    : { outcome: "cancelled" };
}

function renderMessageCard(
  details: AgyDelegationDetails,
  expanded: boolean,
  outputPad: number,
  expandHint: string,
  theme: Theme,
): Component {
  const failed = details.stopReason === "refusal";
  const header = delegationHeader(details.stopReason, failed);
  const headerParts = [theme.fg(header.color, `${header.icon} Antigravity`)];
  if (details.model) {
    headerParts.push(theme.fg("text", details.model));
  }
  if (details.readOnly) {
    headerParts.push(theme.fg("muted", "[read-only]"));
  }
  if (details.durationMs !== undefined) {
    headerParts.push(theme.fg("dim", formatDuration(details.durationMs)));
  }
  if (details.stopReason && details.stopReason !== "end_turn") {
    headerParts.push(
      theme.fg(header.color, formatStopReason(details.stopReason)),
    );
  }

  const box = new Box(outputPad, 1, (line) =>
    theme.bg("customMessageBg", line),
  );
  box.addChild(new Text(headerParts.join(theme.fg("dim", " · ")), 0, 0));

  const taskText = expanded
    ? details.task
    : formatCompactLine(details.task, 110);
  box.addChild(new Text(theme.fg("dim", `▸ ${taskText}`), 0, 0));

  if (details.activities.length > 0) {
    if (expanded) {
      box.addChild(new Spacer(1));
      for (const activity of details.activities) {
        box.addChild(new Text(theme.fg("muted", activity), 0, 0));
      }
    } else {
      const count = details.activities.length;
      const stepLabel = count === 1 ? "1 step" : `${count} steps`;
      box.addChild(
        new Text(theme.fg("muted", `● ${stepLabel} (${expandHint})`), 0, 0),
      );
    }
  }

  box.addChild(new Spacer(1));
  box.addChild(
    new Markdown(details.responseText, 0, 0, getMarkdownTheme(), {
      color: (value) => theme.fg("toolOutput", value),
    }),
  );
  return box;
}

function getToolTimerText(
  state: ToolTimerState,
  isPartial: boolean,
  isError: boolean,
  durationMs: number | undefined,
  invalidate: () => void,
): string | undefined {
  if (state.startedAt !== undefined && isPartial && !state.interval) {
    state.interval = setInterval(() => invalidate(), 1_000);
    state.interval.unref();
  }
  if (!isPartial || isError) {
    state.endedAt ??= Date.now();
    if (state.interval) {
      clearInterval(state.interval);
      state.interval = undefined;
    }
  }
  if (!isPartial && durationMs !== undefined) {
    return `Took ${formatDuration(durationMs)}`;
  }
  if (state.startedAt === undefined) return undefined;
  const end = state.endedAt ?? Date.now();
  return `${isPartial ? "Elapsed" : "Took"} ${formatDuration(end - state.startedAt)}`;
}

export function createAgyExtension(sessionOptions: AgyAcpSessionOptions = {}) {
  return function agy(pi: ExtensionAPI): void {
    const manager = new AgySessionManager(sessionOptions);
    let readOnlyMode = false;

    pi.on("session_start", async (event) => {
      if (event.reason !== "startup") {
        readOnlyMode = false;
        await manager.reset();
      }
    });

    pi.on("session_tree", async (event) => {
      if (event.newLeafId !== event.oldLeafId) {
        await manager.reset();
      }
    });

    pi.on("session_shutdown", async () => {
      readOnlyMode = false;
      await manager.reset();
    });

    pi.registerMessageRenderer<AgyDelegationDetails>(
      CUSTOM_MESSAGE_TYPE,
      (message, { expanded, outputPad, keyHint }, theme) => {
        const details = message.details;
        if (!details) return undefined;
        return renderMessageCard(
          details,
          expanded,
          outputPad,
          keyHint("app.tools.expand", "to view steps"),
          theme,
        );
      },
    );

    const agyTool = defineTool<
      typeof antigravityParameters,
      AgyToolDetails,
      ToolTimerState
    >({
      name: "agy",
      label: "Antigravity (agy)",
      description:
        "Delegate a task to the signed-in Antigravity CLI agent (agy) over ACP. Antigravity owns its internal session and tools, and Pi shows its permission requests.",
      promptSnippet:
        "Delegate a task to the Antigravity CLI agent (agy) when explicitly requested by the user",
      promptGuidelines: [
        "Only call agy when the user explicitly asks to consult, ask, or delegate to Antigravity or agy; do not invoke it proactively during normal coding turns.",
      ],
      executionMode: "sequential",
      parameters: antigravityParameters,
      renderCall(args, theme, context) {
        if (context.executionStarted && context.state.startedAt === undefined) {
          context.state.startedAt = Date.now();
          context.state.endedAt = undefined;
        }
        const parts = [theme.fg("toolTitle", theme.bold("agy"))];
        if (args.model) {
          parts.push(theme.fg("text", args.model));
        }
        if (args.readOnly) {
          parts.push(theme.fg("muted", "[read-only]"));
        }
        if (args.newSession) {
          parts.push(theme.fg("muted", "[new session]"));
        }
        const taskPreview = args.task
          ? context.expanded
            ? args.task
            : formatCompactLine(args.task, 90)
          : "...";
        return new Text(
          `${parts.join(" ")}\n${theme.fg("dim", `  ${taskPreview}`)}`,
          0,
          0,
        );
      },
      renderResult(result, { expanded, isPartial }, theme, context) {
        const timerText = getToolTimerText(
          context.state,
          isPartial,
          context.isError,
          context.durationMs,
          context.invalidate,
        );

        if (isPartial) {
          const partial = result.details as AgyToolPartialDetails | undefined;
          const color =
            partial?.phase === "permission"
              ? "warning"
              : partial?.phase === "cancelling"
                ? "dim"
                : "accent";
          const glyph = partial?.phase === "permission" ? "⚠" : "▸";
          const statusParts = [
            theme.fg(color, `${glyph} ${partial?.statusText ?? "Working..."}`),
          ];
          if (partial?.model) {
            statusParts.push(theme.fg("text", partial.model));
          }
          if (timerText) {
            statusParts.push(theme.fg("dim", timerText));
          }

          const container = new Container();
          container.addChild(
            new Text(statusParts.join(theme.fg("dim", " · ")), 0, 0),
          );
          for (const step of partial?.activities.slice(-LIVE_ACTIVITY_LINES) ??
            []) {
            container.addChild(new Text(theme.fg("muted", step), 0, 0));
          }
          const preview = partial?.preview?.trim();
          if (preview) {
            container.addChild(new Spacer(1));
            container.addChild(
              new Text(
                theme.fg(
                  "toolOutput",
                  preview.split("\n").slice(-LIVE_PREVIEW_LINES).join("\n"),
                ),
                0,
                0,
              ),
            );
          }
          return container;
        }

        const details = result.details as AgyDelegationDetails | undefined;
        const fallbackText = result.content
          .filter(
            (content): content is { type: "text"; text: string } =>
              content.type === "text",
          )
          .map((content) => content.text)
          .join("\n");
        const bodyText = details?.responseText ?? fallbackText;
        const header = delegationHeader(details?.stopReason, context.isError);

        const headerParts = [
          theme.fg(header.color, `${header.icon} ${header.label}`),
        ];
        if (details?.model) {
          headerParts.push(theme.fg("text", details.model));
        }
        if (details?.readOnly) {
          headerParts.push(theme.fg("muted", "[read-only]"));
        }
        const durationLabel =
          timerText ??
          (details?.durationMs !== undefined
            ? `Took ${formatDuration(details.durationMs)}`
            : undefined);
        if (durationLabel) {
          headerParts.push(theme.fg("dim", durationLabel));
        }
        if (
          details?.stopReason &&
          details.stopReason !== "end_turn" &&
          !context.isError
        ) {
          headerParts.push(
            theme.fg(header.color, formatStopReason(details.stopReason)),
          );
        }
        const activityCount = details?.activities?.length ?? 0;
        if (!expanded && activityCount > 0) {
          headerParts.push(
            theme.fg(
              "muted",
              activityCount === 1 ? "1 step" : `${activityCount} steps`,
            ),
          );
        }

        const container = new Container();
        container.addChild(
          new Text(headerParts.join(theme.fg("dim", " · ")), 0, 0),
        );

        if (expanded && activityCount > 0 && details?.activities) {
          container.addChild(new Spacer(1));
          for (const activity of details.activities) {
            container.addChild(new Text(theme.fg("muted", activity), 0, 0));
          }
        }

        if (bodyText) {
          container.addChild(new Spacer(1));
          if (expanded) {
            container.addChild(
              new Markdown(bodyText, 0, 0, getMarkdownTheme(), {
                color: (value) => theme.fg("toolOutput", value),
              }),
            );
          } else {
            const expandHint = context.keyHint("app.tools.expand", "to expand");
            container.addChild(
              new MarkdownPreviewComponent(
                bodyText,
                theme,
                TOOL_PREVIEW_LINES,
                (hidden) =>
                  theme.fg("muted", `… (${hidden} more lines, ${expandHint})`),
              ),
            );
          }
        }

        return container;
      },
      async execute(_toolCallId, params, signal, onUpdate, ctx) {
        const effectiveSignal = signal ?? ctx.signal;
        const readOnly = params.readOnly ?? readOnlyMode;
        try {
          if (params.newSession) {
            await manager.reset();
          }
          const session = await manager.getOrCreate(ctx.cwd);
          const result = await session.runTurn(params.task, {
            model: params.model,
            signal: effectiveSignal,
            onPermission: (request) =>
              handlePermissionPrompt(request, ctx, effectiveSignal, readOnly),
            onActivity: (activity) => {
              const statusText =
                activity.phase === "permission"
                  ? `Waiting for approval: ${activity.text}`
                  : activity.text;
              const update:
                | AgentToolUpdateCallback<AgyToolDetails>
                | undefined = onUpdate;
              update?.({
                content: [{ type: "text", text: statusText }],
                details: {
                  partial: true,
                  phase: activity.phase,
                  statusText,
                  model: activity.model,
                  activities: activity.activities,
                  preview: activity.preview,
                  readOnly,
                },
              });
            },
          });

          const responseText =
            result.text ||
            `(Antigravity: ${formatStopReason(result.stopReason)}.)`;
          return {
            content: [{ type: "text", text: truncateForLlm(responseText) }],
            details: {
              delegated: true,
              task: params.task,
              model: result.model,
              stopReason: result.stopReason,
              activities: result.activities,
              responseText,
              durationMs: result.durationMs,
              readOnly,
            },
          };
        } catch (error) {
          const message =
            error instanceof Error
              ? error.message
              : "Antigravity delegation failed.";
          return {
            content: [{ type: "text", text: message }],
            details: {
              delegated: true,
              task: params.task,
              stopReason:
                error instanceof AgyAcpError && error.cancelled
                  ? "cancelled"
                  : undefined,
              activities: [],
              responseText: message,
              readOnly,
            },
            isError: true,
          };
        }
      },
    });

    pi.registerTool(agyTool);

    const runSlashDelegation = async (
      task: string,
      readOnly: boolean,
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const session = await manager.getOrCreate(ctx.cwd);

      let result: DelegationResult;
      if (ctx.mode === "tui" && ctx.hasUI) {
        const abortController = new AbortController();
        const outcome = await ctx.ui.custom<
          { ok: true; result: DelegationResult } | { ok: false; error: unknown }
        >((tui, theme, keybindings, done) => {
          const panel = new AgyLivePanel(
            tui,
            theme,
            keybindings,
            task,
            readOnly,
            session.getModelName(),
            () => abortController.abort(),
          );
          session
            .runTurn(task, {
              signal: abortController.signal,
              onPermission: (request) =>
                handlePermissionPrompt(
                  request,
                  ctx,
                  abortController.signal,
                  readOnly,
                ),
              onActivity: (activity) => panel.update(activity),
            })
            .then((res) => done({ ok: true, result: res }))
            .catch((error) => done({ ok: false, error }));
          return panel;
        });

        if (!outcome) {
          ctx.ui.notify("Antigravity delegation cancelled.", "info");
          return;
        }
        if (!outcome.ok) {
          throw outcome.error;
        }
        result = outcome.result;
      } else {
        result = await session.runTurn(task, {
          signal: ctx.signal,
          onPermission: (request) =>
            handlePermissionPrompt(request, ctx, ctx.signal, readOnly),
        });
      }

      const responseText = result.text || "No response text was returned.";
      if (ctx.mode === "print") {
        const header = delegationHeader(result.stopReason, false);
        const headerParts = [
          `${header.icon} Antigravity`,
          result.model,
          readOnly ? "[read-only]" : undefined,
          formatDuration(result.durationMs),
          result.stopReason !== "end_turn"
            ? formatStopReason(result.stopReason)
            : undefined,
        ].filter(Boolean);
        console.log(headerParts.join(" · "));
        for (const activity of result.activities) {
          console.log(activity);
        }
        console.log("");
        console.log(responseText);
        return;
      }

      pi.sendMessage<AgyDelegationDetails>(
        {
          customType: CUSTOM_MESSAGE_TYPE,
          content: buildContextContent(task, result, readOnly),
          display: true,
          details: {
            delegated: true,
            task,
            model: result.model,
            stopReason: result.stopReason,
            activities: result.activities,
            responseText,
            durationMs: result.durationMs,
            readOnly,
          },
        },
        { triggerTurn: false },
      );
    };

    const showModelPicker = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const session = await manager.getOrCreate(ctx.cwd);
      await session.ensureConnected(undefined, ctx.signal);
      const models = session.getAvailableModels();
      if (models.length === 0) {
        ctx.ui.notify(
          "No selectable models were reported by agy ACP.",
          "warning",
        );
        return;
      }
      const currentId = session.getModelId();
      const entries = models.map((model) => {
        const currentTag = model.id === currentId ? " (current)" : "";
        const label =
          model.name !== model.id
            ? `${model.name} [${model.id}]${currentTag}`
            : `${model.id}${currentTag}`;
        return { label, id: model.id };
      });
      const selected = await ctx.ui.select(
        "Select Antigravity model",
        entries.map((entry) => entry.label),
      );
      if (!selected) return;
      const match = entries.find((entry) => entry.label === selected);
      if (!match) return;
      const resolvedName = await session.setModel(match.id, ctx.signal);
      ctx.ui.notify(
        `Antigravity model set to ${resolvedName ?? match.id}.`,
        "info",
      );
    };

    const showCommandMenu = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const active = manager.getActiveSession();
      const statusParts = [
        "Antigravity",
        active?.getModelName(),
        active ? "active session" : "idle",
        readOnlyMode ? "read-only" : undefined,
      ].filter(Boolean);
      const toggleLabel = readOnlyMode
        ? "Permissions: Read-only (switch to Ask)"
        : "Permissions: Ask (switch to Read-only)";
      const options = [
        "Delegate task...",
        "Switch model...",
        toggleLabel,
        ...(active ? ["Reset session"] : []),
      ];
      const choice = await ctx.ui.select(statusParts.join(" · "), options);
      if (!choice) return;

      if (choice === "Reset session") {
        await manager.reset();
        ctx.ui.notify("Antigravity session reset.", "info");
        return;
      }
      if (choice === "Switch model...") {
        await showModelPicker(ctx);
        return;
      }
      if (choice === toggleLabel) {
        readOnlyMode = !readOnlyMode;
        ctx.ui.notify(
          readOnlyMode
            ? "Antigravity permissions set to Read-only (auto-deny)."
            : "Antigravity permissions set to Ask.",
          "info",
        );
        return;
      }

      const promptTitle = readOnlyMode
        ? "Delegate read-only task to Antigravity:"
        : "Delegate task to Antigravity:";
      const drafted = await ctx.ui.editor(promptTitle);
      const task = drafted?.trim();
      if (!task) return;
      await runSlashDelegation(task, readOnlyMode, ctx);
    };

    pi.registerCommand("agy", {
      description: "Delegate a task to the Antigravity CLI agent (agy)",
      handler: async (args, ctx) => {
        const task = args.trim();
        try {
          if (!task) {
            if (ctx.mode === "tui" && ctx.hasUI) {
              await showCommandMenu(ctx);
            } else {
              ctx.ui.notify("Usage: /agy <task>", "warning");
            }
            return;
          }
          await runSlashDelegation(task, readOnlyMode, ctx);
        } catch (error) {
          if (error instanceof AgyAcpError && error.cancelled) {
            ctx.ui.notify("Antigravity delegation cancelled.", "info");
            return;
          }
          const message =
            error instanceof Error
              ? error.message
              : "Antigravity delegation failed.";
          ctx.ui.notify(message, "error");
        }
      },
    });
  };
}

export default createAgyExtension();
