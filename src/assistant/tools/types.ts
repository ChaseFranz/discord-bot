import type { Modality } from '../../storage/ports.js';

/** JSON Schema for a tool's input object, as sent to Claude in `input_schema`. */
export interface JsonObjectSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
  [key: string]: unknown;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JsonObjectSchema;
  /**
   * Calls to this tool written one after another in a single reply may run at the same time (each
   * may take seconds: several songs asked for at once). The tool keeps their effects in the order
   * they were called. Not sent to the model.
   */
  parallel?: boolean;
  /**
   * A call usually takes seconds (finding a song), so in a voice call people should hear something
   * before it runs. Not sent to the model.
   */
  slow?: boolean;
}

export interface ToolResult {
  content: string;
  isError?: boolean;
}

/** Mutable flags a tool can set for the turn it runs in. */
export interface TurnSignals {
  /** Set by say_nothing and stop_speaking: don't voice a reply for this turn. */
  silenceRequested: boolean;
  /** Set by stop_speaking: someone told the assistant to stop, so whatever it was saying ends too. */
  stopRequested: boolean;
  /** Set by leave_call in a call: leave once this turn's reply has been said. */
  leaveRequested: boolean;
}

/** Who a tool call is acting for. Filled in by the harness, never by the model. */
export interface ToolContext {
  guildId: string;
  userId: string;
  userDisplayName: string;
  modality: Modality;
  /** Voice channel the requesting person is in right now, if any. */
  voiceChannelId: string | undefined;
  /** Text channel the request came from (a voice channel's own chat for spoken requests). */
  textChannelId: string | undefined;
  /**
   * When they started asking: began speaking, in a call. A tool acts on what they knew then, so that
   * several people asking for the same thing at once ("skip this song") get it done once.
   */
  requestedAt: number;
  signals: TurnSignals;
}

/**
 * A source of tools for the assistant. Implementations: native in-process tools
 * (music, voice control) and MCP servers (memory). Tool lists must be stable for the
 * life of the process: the tools array is the very start of the prompt-cache prefix.
 */
export interface ToolProvider {
  readonly id: string;
  listTools(): readonly ToolDefinition[];
  callTool(name: string, input: unknown, context: ToolContext): Promise<ToolResult>;
}
