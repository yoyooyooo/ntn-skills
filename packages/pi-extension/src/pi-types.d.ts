declare module "@earendil-works/pi-coding-agent" {
  import type { Static, TSchema } from "typebox";

  export type ExtensionMode = "tui" | "rpc" | "json" | "print";

  export interface PiTheme {
    fg(token: string, text: string): string;
    bg(token: string, text: string): string;
    bold(text: string): string;
  }

  export interface PiComponent {
    render(width: number): string[];
    invalidate(): void;
    dispose?(): void;
  }

  export interface AutocompleteItem {
    value: string;
    label: string;
    description?: string;
  }

  export interface AutocompleteSuggestions {
    items: AutocompleteItem[];
    prefix: string;
  }

  export interface AutocompleteProvider {
    triggerCharacters?: string[];
    getSuggestions(
      lines: string[],
      cursorLine: number,
      cursorCol: number,
      options: { signal: AbortSignal; force?: boolean },
    ): Promise<AutocompleteSuggestions | null>;
    applyCompletion(
      lines: string[],
      cursorLine: number,
      cursorCol: number,
      item: AutocompleteItem,
      prefix: string,
    ): { lines: string[]; cursorLine: number; cursorCol: number };
    shouldTriggerFileCompletion?(lines: string[], cursorLine: number, cursorCol: number): boolean;
  }

  export interface ExtensionUIContext {
    notify(message: string, type?: "info" | "warning" | "error"): void;
    setStatus(key: string, text: string | undefined): void;
    setEditorText?(text: string): void;
    setWidget?(
      key: string,
      content: string[] | ((tui: unknown, theme: PiTheme) => PiComponent) | undefined,
    ): void;
    onTerminalInput(
      handler: (data: string) => { consume?: boolean; data?: string } | undefined,
    ): () => void;
    addAutocompleteProvider(factory: (current: AutocompleteProvider) => AutocompleteProvider): void;
  }

  export interface SessionContextMessage {
    role: string;
    customType?: string;
    toolName?: string;
    content?: unknown;
    display?: boolean;
    details?: unknown;
  }

  export interface ExtensionSessionManager {
    buildSessionContext?(): { messages?: SessionContextMessage[] };
  }

  export interface ExtensionContext {
    ui: ExtensionUIContext;
    mode: ExtensionMode;
    hasUI: boolean;
    cwd: string;
    isIdle?(): boolean;
    sessionManager?: ExtensionSessionManager;
  }

  export interface SessionStartEvent {
    type: "session_start";
    reason: "startup" | "reload" | "new" | "resume" | "fork";
  }

  export interface InputEvent {
    type: "input";
    text: string;
    images?: unknown[];
    source: "interactive" | "rpc" | "extension";
    streamingBehavior?: "steer" | "followUp";
  }

  export type InputEventResult =
    | { action: "continue" }
    | { action: "transform"; text: string; images?: unknown[] }
    | { action: "handled" };

  export interface BeforeAgentStartEvent {
    prompt?: string;
    messageType?: "user" | "custom";
    systemPrompt?: string | string[];
    systemPromptOptions?: {
      skills?: Array<{ name?: string; [k: string]: unknown }>;
      forceSystemPrompt?: string;
      sections?: Record<string, string>;
      [k: string]: unknown;
    };
  }

  export interface BeforeAgentStartResult {
    message?: {
      customType: string;
      content: string;
      display?: boolean;
      details?: unknown;
    };
    systemPrompt?: string | string[];
  }

  export interface MessageRenderOptions {
    expanded: boolean;
    outputPad?: number;
    keyText?: (action: string) => string;
  }

  export interface ToolRenderContext {
    expanded?: boolean;
    isPartial?: boolean;
    isError?: boolean;
    outputPad?: number;
    cwd?: string;
    lastComponent?: unknown;
    args?: unknown;
    keyText?: (action: string) => string;
  }

  export interface ToolRenderers {
    renderCall?: (args: any, theme: PiTheme, context: ToolRenderContext) => PiComponent;
    renderResult?: (
      result: { content: Array<{ type: string; text?: string }>; details?: any },
      options: { expanded: boolean; isPartial?: boolean },
      theme: PiTheme,
      context: ToolRenderContext,
    ) => PiComponent;
    [k: string]: unknown;
  }

  export type ToolRendererResolver = (
    toolName: string,
    next: () => ToolRenderers | undefined,
  ) => ToolRenderers | undefined;

  export interface ToolDefinition<TParams extends TSchema = TSchema, TDetails = unknown> {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    parameters: TParams;
    annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean };
    execute(
      toolCallId: string,
      params: Static<TParams>,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: ExtensionContext,
    ): Promise<{ content: Array<{ type: "text"; text: string }>; details?: TDetails }>;
    renderCall?: (args: Static<TParams>, theme: PiTheme, context: ToolRenderContext) => PiComponent;
    renderResult?: (
      result: { content: Array<{ type: string; text?: string }>; details?: TDetails },
      options: { expanded: boolean; isPartial?: boolean },
      theme: PiTheme,
      context?: ToolRenderContext,
    ) => PiComponent;
  }

  export interface ToolCallEvent {
    type?: "tool_call";
    toolCallId?: string;
    toolName: string;
    input: Record<string, unknown>;
  }

  export interface ToolCallEventResult {
    block?: boolean;
    reason?: string;
  }

  export interface ExtensionAPI {
    on(
      event: "session_start",
      handler: (event: SessionStartEvent, ctx: ExtensionContext) => Promise<void> | void,
    ): () => void;
    on(
      event: "input",
      handler: (
        event: InputEvent,
        ctx: ExtensionContext,
      ) => Promise<InputEventResult | undefined> | InputEventResult | undefined,
    ): () => void;
    on(
      event: "before_agent_start",
      handler: (
        event: BeforeAgentStartEvent,
        ctx: ExtensionContext,
      ) => Promise<BeforeAgentStartResult | undefined> | BeforeAgentStartResult | undefined,
    ): () => void;
    on(
      event: "context",
      handler: (
        event: { type: "context"; messages: SessionContextMessage[] },
        ctx: ExtensionContext,
      ) =>
        | Promise<{ messages?: SessionContextMessage[] } | undefined>
        | { messages?: SessionContextMessage[] }
        | undefined,
    ): () => void;
    on(
      event: "tool_call",
      handler: (
        event: ToolCallEvent,
        ctx: ExtensionContext,
      ) => Promise<ToolCallEventResult | undefined> | ToolCallEventResult | undefined,
    ): () => void;
    on(
      event: "agent_end",
      handler: (event: { type: "agent_end" }, ctx: ExtensionContext) => Promise<void> | void,
    ): () => void;
    registerMessageRenderer?(
      customType: string,
      renderer: (
        message: { customType: string; content: unknown; details?: unknown },
        options: MessageRenderOptions,
        theme: PiTheme,
      ) => PiComponent | undefined,
    ): void;
    registerToolRenderer?(resolver: ToolRendererResolver): void;
    registerTool<TParams extends TSchema = TSchema, TDetails = unknown>(
      tool: ToolDefinition<TParams, TDetails>,
    ): void;
    registerCommand(
      name: string,
      options: {
        description?: string;
        handler: (args: string, ctx: ExtensionContext) => Promise<void>;
      },
    ): void;
    sendMessage?(
      message: {
        customType: string;
        content: string;
        display?: boolean;
        details?: unknown;
      },
      options?: {
        triggerTurn?: boolean;
        deliverAs?: "steer" | "followUp" | "nextTurn";
      },
    ): void;
  }
}
