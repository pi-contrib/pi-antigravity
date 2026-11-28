import {
  type AgentToolUpdateCallback,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  DynamicBorder,
  defineTool,
  type ExtensionAPI,
  type ExtensionCommandContext,
  type ExtensionContext,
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
  type SelectItem,
  SelectList,
  type SelectListTheme,
  type SettingItem,
  SettingsList,
  type SettingsListTheme,
  Spacer,
  Text,
  type TUI,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { askQuestions, splitRecommended } from "@pi-contrib/pi-tui";
import { Type } from "typebox";
import {
  AgyAcpError,
  AgyAcpSession,
  type AgyAcpSessionOptions,
  type AgyQuestion,
  type DelegationActivity,
  type DelegationResult,
  formatPermissionDetails,
  formatQuestionAnswers,
  formatStopReason,
  type PermissionDecision,
  type PermissionOption,
  type PermissionRequest,
  parseQuestionAnswers,
  redactSecrets,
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
  context: Type.Optional(
    Type.Boolean({
      description:
        "Share the recent Pi conversation with Antigravity as background (bounded and redacted). Defaults to the sticky /agy context setting.",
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
  contextMessages?: number;
  contextOmitted?: number;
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

/**
 * Lines for the "▸ task" row of the live panel and result card. A follow-up
 * built from question answers renders as a numbered list instead of one
 * compacted line; other tasks stay a single line. `maxLength` compacts each
 * line (omit it to show everything in full); `maxItems` caps the list.
 */
export function formatTaskLines(
  task: string,
  options: { maxLength?: number; maxItems?: number } = {},
): string[] {
  const { maxLength, maxItems } = options;
  const compact = (text: string) =>
    maxLength === undefined ? text : formatCompactLine(text, maxLength);
  const parsed = parseQuestionAnswers(task);
  if (!parsed) return [`▸ ${compact(task)}`];
  const shown =
    maxItems === undefined ? parsed.answers : parsed.answers.slice(0, maxItems);
  const lines = [
    "▸ Your answers",
    ...shown.map(
      ({ question, answer }, index) =>
        `  ${compact(`${index + 1}. ${question} → ${answer}`)}`,
    ),
  ];
  const hidden = parsed.answers.length - shown.length;
  if (hidden > 0) lines.push(`  … ${hidden} more`);
  if (parsed.note) {
    lines.push(
      `  ${compact(parsed.note === AGY_FINISHED_NOTE ? "(Finished questions early)" : parsed.note)}`,
    );
  }
  return lines;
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

export const PI_CONTEXT_MAX_CHARS = 24_000;
const PI_CONTEXT_MESSAGE_CHARS = 4_000;
const PI_CONTEXT_TOOL_RESULT_CHARS = 1_500;
const PI_CONTEXT_TOOL_ARGS_CHARS = 200;
const AGY_TOOL_NAME = "agy";

/** Minimal structural view of Pi's model-visible messages. */
type PiContextMessage = {
  role?: string;
  content?: unknown;
  timestamp?: number;
  toolName?: string;
  customType?: string;
  command?: string;
  output?: string;
  exitCode?: number;
  summary?: string;
};

export type PiContextPreamble = {
  text: string;
  messageCount: number;
  omittedCount: number;
  latestTimestamp?: number;
};

function clip(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max
    ? `${trimmed.slice(0, max)}\n[… ${trimmed.length - max} more chars]`
    : trimmed;
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const block = part as { type?: string; text?: string };
      if (block.type === "text") return block.text ?? "";
      if (block.type === "image") return "[image]";
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

/** Render one Pi message as transcript text; undefined to skip it. */
function renderPiMessage(message: PiContextMessage): string | undefined {
  switch (message.role) {
    case "user": {
      const text = contentText(message.content);
      return text.trim()
        ? `User:\n${clip(text, PI_CONTEXT_MESSAGE_CHARS)}`
        : undefined;
    }
    case "assistant": {
      const parts: string[] = [];
      for (const part of Array.isArray(message.content)
        ? message.content
        : []) {
        const block = part as {
          type?: string;
          text?: string;
          name?: string;
          arguments?: unknown;
        };
        if (block.type === "text" && block.text?.trim()) {
          parts.push(clip(block.text, PI_CONTEXT_MESSAGE_CHARS));
        } else if (block.type === "toolCall" && block.name !== AGY_TOOL_NAME) {
          const args = clip(
            JSON.stringify(block.arguments ?? {}),
            PI_CONTEXT_TOOL_ARGS_CHARS,
          ).replace(/\n\[… \d+ more chars\]$/, "…");
          parts.push(`→ ${block.name ?? "tool"} ${args}`);
        }
      }
      return parts.length > 0 ? `Pi:\n${parts.join("\n")}` : undefined;
    }
    case "toolResult": {
      if (message.toolName === AGY_TOOL_NAME) return undefined;
      const text = contentText(message.content);
      return text.trim()
        ? `← ${message.toolName ?? "tool"} result:\n${clip(text, PI_CONTEXT_TOOL_RESULT_CHARS)}`
        : undefined;
    }
    case "bashExecution": {
      const exit =
        typeof message.exitCode === "number"
          ? ` (exit ${message.exitCode})`
          : "";
      return `User ran $ ${message.command ?? ""}${exit}:\n${clip(message.output ?? "", PI_CONTEXT_TOOL_RESULT_CHARS)}`;
    }
    case "custom": {
      if (message.customType === CUSTOM_MESSAGE_TYPE) return undefined;
      const text = contentText(message.content);
      return text.trim()
        ? `Note (${message.customType ?? "extension"}):\n${clip(text, PI_CONTEXT_TOOL_RESULT_CHARS)}`
        : undefined;
    }
    case "compactionSummary":
    case "branchSummary":
      return message.summary?.trim()
        ? `Summary of earlier conversation:\n${clip(message.summary, PI_CONTEXT_MESSAGE_CHARS)}`
        : undefined;
    default:
      return undefined;
  }
}

/**
 * Build a bounded, redacted transcript of the Pi conversation (newest messages
 * win) to hand Antigravity as background. Messages at or before
 * `sinceTimestamp` were already shared with the warm session and are skipped.
 * Earlier Antigravity delegations are omitted because agy already has them.
 */
export function buildPiContextPreamble(
  messages: readonly unknown[],
  options: { maxChars?: number; sinceTimestamp?: number } = {},
): PiContextPreamble | undefined {
  const maxChars = options.maxChars ?? PI_CONTEXT_MAX_CHARS;
  const fresh = (messages as PiContextMessage[]).filter(
    (message) =>
      options.sinceTimestamp === undefined ||
      typeof message.timestamp !== "number" ||
      message.timestamp > options.sinceTimestamp,
  );
  const rendered: string[] = [];
  let used = 0;
  let omitted = 0;
  let latestTimestamp: number | undefined;
  for (let i = fresh.length - 1; i >= 0; i -= 1) {
    const message = fresh[i];
    const text = renderPiMessage(message);
    if (typeof message.timestamp === "number") {
      latestTimestamp = Math.max(latestTimestamp ?? 0, message.timestamp);
    }
    if (!text) continue;
    if (used + text.length > maxChars) {
      omitted = fresh
        .slice(0, i + 1)
        .filter((m) => renderPiMessage(m) !== undefined).length;
      break;
    }
    rendered.unshift(redactSecrets(text));
    used += text.length + 2;
  }
  if (rendered.length === 0) return undefined;
  const header = [
    "Background from the user's Pi coding session (another coding agent working in this same repository). Use it for context only; the task that follows is what to do.",
    options.sinceTimestamp !== undefined
      ? "This continues the Pi context shared with you earlier in this session."
      : undefined,
    omitted > 0 ? `[${omitted} earlier messages omitted]` : undefined,
  ]
    .filter(Boolean)
    .join("\n");
  return {
    text: `<pi_conversation>\n${header}\n\n${rendered.join("\n\n")}\n</pi_conversation>`,
    messageCount: rendered.length,
    omittedCount: omitted,
    latestTimestamp,
  };
}

/** Prefix the task with shared Pi context, if any. */
export function withPiContext(
  task: string,
  preamble: PiContextPreamble | undefined,
): string {
  return preamble ? `${preamble.text}\n\nTask:\n${task}` : task;
}

function formatContextLine(
  details: Pick<AgyDelegationDetails, "contextMessages" | "contextOmitted">,
): string | undefined {
  if (!details.contextMessages) return undefined;
  const plural = details.contextMessages === 1 ? "" : "s";
  const omitted = details.contextOmitted
    ? ` (${details.contextOmitted} older omitted)`
    : "";
  return `Shared Pi context: ${details.contextMessages} message${plural}${omitted}`;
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
      ...formatTaskLines(this.task, {
        maxLength: innerWidth,
        maxItems: LIVE_ACTIVITY_LINES,
      }).map(
        (line) => ` ${truncateToWidth(this.theme.fg("dim", line), innerWidth)}`,
      ),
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

const DELEGATE_ACTION = "Delegate task...";
const SETTINGS_ACTION = "Settings...";
const RESET_ACTION = "Reset session";
const PERMISSION_VALUES = ["Ask", "Read-only"] as const;
const PERMISSION_DESCRIPTIONS: Record<
  (typeof PERMISSION_VALUES)[number],
  string
> = {
  Ask: "Ask: Antigravity's permission requests are shown in Pi.",
  "Read-only":
    "Read-only: edit and command permission prompts are auto-denied without interrupting you.",
};

type SettingsSnapshot = {
  readOnly: boolean;
  shareContext: boolean;
};

export type SettingsBindings = {
  current: () => SettingsSnapshot;
  /** Switch the session model; resolves to the display name. */
  setModel: (modelId: string) => Promise<string | undefined>;
  setReadOnly: (enabled: boolean) => void;
  setShareContext: (enabled: boolean) => void;
};

function settingsListTheme(theme: Theme): SettingsListTheme {
  return {
    label: (text, selected) => (selected ? theme.fg("accent", text) : text),
    value: (text, selected) =>
      selected ? theme.fg("accent", text) : theme.fg("muted", text),
    description: (text) => theme.fg("dim", text),
    cursor: theme.fg("accent", "→ "),
    hint: (text) => theme.fg("dim", text),
  };
}

function selectListTheme(theme: Theme): SelectListTheme {
  return {
    selectedPrefix: (text) => theme.fg("accent", text),
    selectedText: (text) => theme.fg("accent", text),
    description: (text) => theme.fg("muted", text),
    scrollInfo: (text) => theme.fg("muted", text),
    noMatch: (text) => theme.fg("muted", text),
  };
}

/** Titled picker shown as a SettingsList submenu (Esc returns to the list). */
class PickerSubmenu extends Container {
  private readonly list: SelectList;

  constructor(
    theme: Theme,
    title: string,
    description: string,
    items: SelectItem[],
    currentValue: string,
    onSelect: (value: string) => void,
    onCancel: () => void,
  ) {
    super();
    this.addChild(new Text(theme.bold(theme.fg("accent", title)), 0, 0));
    this.addChild(new Spacer(1));
    this.addChild(new Text(theme.fg("muted", description), 0, 0));
    this.addChild(new Spacer(1));
    this.list = new SelectList(
      items,
      Math.max(1, Math.min(items.length, 10)),
      selectListTheme(theme),
      { minPrimaryColumnWidth: 12, maxPrimaryColumnWidth: 32 },
    );
    const index = items.findIndex((item) => item.value === currentValue);
    if (index >= 0) this.list.setSelectedIndex(index);
    this.list.onSelect = (item) => onSelect(item.value);
    this.list.onCancel = onCancel;
    this.addChild(this.list);
    this.addChild(new Spacer(1));
    this.addChild(
      new Text(theme.fg("dim", "  Enter to select · Esc to go back"), 0, 0),
    );
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
  }
}

function modelValueLabel(session: AgyAcpSession): string {
  return session.getModelName() ?? "default";
}

/**
 * Persistent `/agy` settings screen built on Pi's SettingsList idiom:
 * Enter/Space cycles simple values in place, Model opens a live picker,
 * and nothing closes until Esc.
 */
export function createSettingsPanel(
  tui: TUI,
  theme: Theme,
  session: AgyAcpSession,
  bindings: SettingsBindings,
  onClose: () => void,
  onError: (message: string) => void = () => {},
): Component & { capturesViewportInput?: boolean } {
  const state = bindings.current();
  const permissionValue = (readOnly: boolean) =>
    readOnly ? PERMISSION_VALUES[1] : PERMISSION_VALUES[0];

  const permissionItem: SettingItem = {
    id: "permissions",
    label: "Permissions",
    description: PERMISSION_DESCRIPTIONS[permissionValue(state.readOnly)],
    currentValue: permissionValue(state.readOnly),
    values: [...PERMISSION_VALUES],
  };

  const items: SettingItem[] = [
    {
      id: "model",
      label: "Model",
      description:
        "Model for this Antigravity session, as reported live by agy over ACP.",
      currentValue: modelValueLabel(session),
      submenu: (_value, rawDone) => {
        // Async model switches may settle after Esc; close the submenu once.
        let settled = false;
        const done = (value?: string) => {
          if (settled) return;
          settled = true;
          rawDone(value);
        };
        const models = session.getAvailableModels();
        const options: SelectItem[] =
          models.length > 0
            ? models.map((model) => ({
                value: model.id,
                label: model.name,
                description: model.name !== model.id ? model.id : undefined,
              }))
            : [
                {
                  value: "",
                  label: "No models reported",
                  description: "agy did not report selectable models",
                },
              ];
        return new PickerSubmenu(
          theme,
          "Model",
          "Models reported live by Antigravity.",
          options,
          session.getModelId() ?? "",
          (value) => {
            if (!value || value === session.getModelId()) {
              done();
              return;
            }
            bindings
              .setModel(value)
              .then((name) => {
                const label = name ?? value;
                if (settled) list.updateValue("model", label);
                else done(label);
              })
              .catch((error: unknown) => {
                onError(
                  error instanceof Error
                    ? error.message
                    : "Failed to switch Antigravity model.",
                );
                done();
              })
              .finally(() => tui.requestRender());
          },
          () => done(),
        );
      },
    },
    permissionItem,
    {
      id: "context",
      label: "Share Pi conversation",
      description:
        "Prepend the recent Pi conversation (bounded, redacted) to /agy tasks. The agy tool can override this per call.",
      currentValue: state.shareContext ? "on" : "off",
      values: ["off", "on"],
    },
  ];

  const list = new SettingsList(
    items,
    items.length + 2,
    settingsListTheme(theme),
    (id, value) => {
      if (id === "permissions") {
        const readOnly = value === PERMISSION_VALUES[1];
        bindings.setReadOnly(readOnly);
        permissionItem.description =
          PERMISSION_DESCRIPTIONS[permissionValue(readOnly)];
      } else if (id === "context") {
        bindings.setShareContext(value === "on");
      }
    },
    onClose,
  );

  const container = new Container();
  container.addChild(
    new Text(theme.bold(theme.fg("accent", "Antigravity settings")), 0, 0),
  );
  container.addChild(
    new Text(
      theme.fg("dim", "Sticky for this Pi session · defaults for the agy tool"),
      0,
      0,
    ),
  );
  container.addChild(new Spacer(1));
  container.addChild(list);

  return {
    capturesViewportInput: list.capturesViewportInput,
    render: (width) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data) => {
      list.handleInput(data);
      tui.requestRender();
    },
  };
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

export const QUESTIONS_DISMISSED_NOTE =
  "[The user dismissed Antigravity's questions. Do not answer them on the user's behalf; ask the user how to proceed.]";

/**
 * Ask agy's structured questions through the shared pi-contrib question panel
 * (plain dialogs in UIs without custom components) and format the answers as
 * the follow-up prompt. Returns undefined when there is no UI or the user
 * dismisses the questions, which ends the question loop.
 */
export async function collectQuestionAnswers(
  questions: AgyQuestion[],
  ctx: DelegationContext,
  signal: AbortSignal | undefined,
): Promise<QuestionRound | undefined> {
  const answers = await askQuestions(
    ctx,
    questions.map((item) => ({
      id: item.id,
      question: item.question,
      multiSelect: item.multiSelect,
      options: item.options.map((option) => splitRecommended(option)),
    })),
    {
      agentName: "Antigravity",
      signal,
      // The shared panel is agent-agnostic; agy's wording lives here.
      skipAnswer: AGY_SKIP_ANSWER,
      finishLabel: "Finish questions",
      finishAnswer: AGY_SKIP_ANSWER,
    },
  );
  if (!answers) return undefined;
  const byId = new Map(questions.map((item) => [item.id, item.question]));
  const finished = answers.some((answer) => answer.kind === "finish");
  const prompt = formatQuestionAnswers(
    answers.map(({ id, answer }) => ({
      question: byId.get(id) ?? id,
      answer,
    })),
  );
  return {
    prompt: finished ? `${prompt}\n\n${AGY_FINISHED_NOTE}` : prompt,
    finished,
  };
}

/** One answered round: the follow-up prompt, and whether the user finished. */
export type QuestionRound = { prompt: string; finished: boolean };

const AGY_SKIP_ANSWER = "No preference, use your recommendation.";

export const AGY_FINISHED_NOTE =
  "The user finished the questions early. Do not ask any more questions; proceed using your recommendations for anything left unanswered.";

/** Combine question/answer rounds into one result for the `agy` tool. */
export function mergeRounds(
  rounds: DelegationResult[],
  answers: string[],
): DelegationResult {
  const last = rounds[rounds.length - 1];
  if (!last) throw new AgyAcpError("Antigravity returned no result.");
  if (rounds.length === 1) return last;
  return {
    ...last,
    text: rounds
      .flatMap((round, index) => [
        round.text,
        answers[index]
          ? answers[index].replace(
              "Answers to your questions:",
              "User answered:",
            )
          : "",
      ])
      .filter(Boolean)
      .join("\n\n---\n\n"),
    activities: rounds.flatMap((round) => round.activities),
    durationMs: rounds.reduce((total, round) => total + round.durationMs, 0),
  };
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
  if (details.contextMessages) {
    headerParts.push(theme.fg("muted", "+ctx"));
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

  const taskLines = formatTaskLines(
    details.task,
    expanded ? {} : { maxLength: 110 },
  );
  box.addChild(new Text(theme.fg("dim", taskLines.join("\n")), 0, 0));

  const contextLine = expanded ? formatContextLine(details) : undefined;
  if (contextLine) {
    box.addChild(new Text(theme.fg("dim", contextLine), 0, 0));
  }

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
    let shareContext = false;
    /** Newest Pi message timestamp already shared with each warm session. */
    const sharedThrough = new WeakMap<AgyAcpSession, number>();

    const resetStickyPreferences = () => {
      readOnlyMode = false;
      shareContext = false;
    };

    /**
     * Build the Pi-context preamble for a turn. A warm session only receives
     * messages newer than what it already saw; a cold one gets the full
     * bounded window.
     */
    const preparePiContext = (
      session: AgyAcpSession,
      ctx: Partial<Pick<ExtensionContext, "sessionManager">>,
      enabled: boolean,
    ): PiContextPreamble | undefined => {
      if (!enabled) return undefined;
      if (!session.isActive()) sharedThrough.delete(session);
      let messages: unknown[] = [];
      try {
        messages = ctx.sessionManager?.buildSessionProjection().messages ?? [];
      } catch {
        return undefined;
      }
      return buildPiContextPreamble(messages, {
        sinceTimestamp: sharedThrough.get(session),
      });
    };

    const markPiContextShared = (
      session: AgyAcpSession,
      preamble: PiContextPreamble | undefined,
    ): void => {
      if (preamble?.latestTimestamp !== undefined) {
        sharedThrough.set(session, preamble.latestTimestamp);
      }
    };

    pi.on("session_start", async (event) => {
      if (event.reason !== "startup") {
        resetStickyPreferences();
        await manager.reset();
      }
    });

    pi.on("session_tree", async (event) => {
      if (event.newLeafId !== event.oldLeafId) {
        await manager.reset();
      }
    });

    pi.on("session_shutdown", async () => {
      resetStickyPreferences();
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
        if (args.context) {
          parts.push(theme.fg("muted", "[+context]"));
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
        if (details?.contextMessages) {
          headerParts.push(theme.fg("muted", "+ctx"));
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

        const contextLine =
          expanded && details ? formatContextLine(details) : undefined;
        if (contextLine) {
          container.addChild(new Text(theme.fg("dim", contextLine), 0, 0));
        }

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
          const rounds: DelegationResult[] = [];
          const answerPrompts: string[] = [];
          let dismissedQuestions = false;
          let finishedAsking = false;
          const preamble = preparePiContext(
            session,
            ctx,
            params.context ?? shareContext,
          );
          let prompt = withPiContext(params.task, preamble);
          let model = params.model;
          for (;;) {
            const round = await session.runTurn(prompt, {
              model,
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
            if (rounds.length === 0) markPiContextShared(session, preamble);
            rounds.push(round);
            model = undefined;
            // After "Finish questions", don't reopen the panel if agy asks anyway.
            if (finishedAsking) break;
            const answers = await collectQuestionAnswers(
              round.questions,
              ctx,
              effectiveSignal,
            );
            if (!answers) {
              // With a UI, no answers means the user dismissed the questions;
              // without one, Pi's model is expected to answer them itself.
              dismissedQuestions = round.questions.length > 0 && ctx.hasUI;
              break;
            }
            answerPrompts.push(answers.prompt);
            prompt = answers.prompt;
            finishedAsking = answers.finished;
          }

          const result = mergeRounds(rounds, answerPrompts);
          const responseText =
            result.text ||
            `(Antigravity: ${formatStopReason(result.stopReason)}.)`;
          const llmText = dismissedQuestions
            ? `${responseText}\n\n${QUESTIONS_DISMISSED_NOTE}`
            : responseText;
          return {
            content: [{ type: "text", text: truncateForLlm(llmText) }],
            details: {
              delegated: true,
              task: params.task,
              model: result.model,
              stopReason: result.stopReason,
              activities: result.activities,
              responseText,
              durationMs: result.durationMs,
              readOnly,
              contextMessages: preamble?.messageCount,
              contextOmitted: preamble?.omittedCount || undefined,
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
      let prompt = task;
      let finishedAsking = false;
      for (;;) {
        const result = await runSlashTurn(prompt, readOnly, ctx);
        // After "Finish questions", don't reopen the panel if agy asks anyway.
        if (!result || ctx.mode !== "tui" || finishedAsking) return;
        const answers = await collectQuestionAnswers(
          result.questions,
          ctx,
          ctx.signal,
        );
        if (!answers) return;
        prompt = answers.prompt;
        finishedAsking = answers.finished;
      }
    };

    const runSlashTurn = async (
      task: string,
      readOnly: boolean,
      ctx: ExtensionCommandContext,
    ): Promise<DelegationResult | undefined> => {
      const session = await manager.getOrCreate(ctx.cwd);
      const preamble = preparePiContext(session, ctx, shareContext);
      const prompt = withPiContext(task, preamble);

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
            .runTurn(prompt, {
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
          return undefined;
        }
        if (!outcome.ok) {
          throw outcome.error;
        }
        result = outcome.result;
      } else {
        result = await session.runTurn(prompt, {
          signal: ctx.signal,
          onPermission: (request) =>
            handlePermissionPrompt(request, ctx, ctx.signal, readOnly),
        });
      }

      markPiContextShared(session, preamble);
      const responseText = result.text || "No response text was returned.";
      if (ctx.mode === "print") {
        const header = delegationHeader(result.stopReason, false);
        const headerParts = [
          `${header.icon} Antigravity`,
          result.model,
          readOnly ? "[read-only]" : undefined,
          preamble ? "+ctx" : undefined,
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
        return result;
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
            contextMessages: preamble?.messageCount,
            contextOmitted: preamble?.omittedCount || undefined,
          },
        },
        { triggerTurn: false },
      );
      return result;
    };

    const showSettings = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      const session = await manager.getOrCreate(ctx.cwd);
      await session.ensureConnected(undefined, ctx.signal);
      await ctx.ui.custom<void>((tui, theme, _keybindings, done) =>
        createSettingsPanel(
          tui,
          theme,
          session,
          {
            current: () => ({ readOnly: readOnlyMode, shareContext }),
            setModel: (modelId) => session.setModel(modelId, ctx.signal),
            setReadOnly: (enabled) => {
              readOnlyMode = enabled;
            },
            setShareContext: (enabled) => {
              shareContext = enabled;
            },
          },
          () => done(undefined),
          (message) => ctx.ui.notify(message, "error"),
        ),
      );
    };

    const describeStatus = (): string => {
      const active = manager.getActiveSession();
      return [
        "Antigravity",
        active?.getModelName(),
        readOnlyMode ? "Read-only" : undefined,
        shareContext ? "+Pi context" : undefined,
        active ? "active session" : "idle",
      ]
        .filter(Boolean)
        .join(" · ");
    };

    /**
     * Bare `/agy`: an action menu. "Settings..." opens a persistent settings
     * screen and returns here on Esc, so you can configure and then delegate
     * without re-running the command.
     */
    const showCommandMenu = async (
      ctx: ExtensionCommandContext,
    ): Promise<void> => {
      for (;;) {
        const options = [
          DELEGATE_ACTION,
          SETTINGS_ACTION,
          ...(manager.getActiveSession() ? [RESET_ACTION] : []),
        ];
        const choice = await ctx.ui.select(describeStatus(), options);
        if (!choice) return;

        if (choice === SETTINGS_ACTION) {
          await showSettings(ctx);
          continue;
        }
        if (choice === RESET_ACTION) {
          await manager.reset();
          ctx.ui.notify("Antigravity session reset.", "info");
          continue;
        }

        const promptTitle = readOnlyMode
          ? "Delegate read-only task to Antigravity:"
          : "Delegate task to Antigravity:";
        const drafted = await ctx.ui.editor(promptTitle);
        const task = drafted?.trim();
        if (!task) continue;
        await runSlashDelegation(task, readOnlyMode, ctx);
        return;
      }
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
