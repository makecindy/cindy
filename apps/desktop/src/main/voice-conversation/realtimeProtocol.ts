import {
  realtimeSpeedRange,
  type RealtimeProtocol,
} from '../../shared/realtimeVoice.js';

const PROMPT_ECHO_PUNCTUATION = /[\s,，、.。;；:：!！?？"'`()（）[\]【】\-_/]+/g;

/**
 * Guard against Whisper / 4o-transcribe echoing a comma-separated prompt list
 * verbatim when captured audio is silence or low-energy noise.
 */
export function isPromptEchoTranscript(transcript: string, prompt?: string): boolean {
  const rawPrompt = prompt?.trim();
  const rawTranscript = transcript.trim();
  if (!rawPrompt || !rawTranscript) return false;
  const normPrompt = rawPrompt.toLowerCase().replace(PROMPT_ECHO_PUNCTUATION, '');
  const normTranscript = rawTranscript.toLowerCase().replace(PROMPT_ECHO_PUNCTUATION, '');
  if (!normPrompt || !normTranscript) return false;
  if (normTranscript === normPrompt) return true;
  if (normTranscript.length >= 16 && normPrompt.includes(normTranscript)) return true;
  if (normPrompt.length >= 16 && normTranscript.includes(normPrompt)) return true;
  const terms = Array.from(
    new Set(
      rawPrompt
        .split(/[,，、;\n]+/)
        .map((term) => term.trim().toLowerCase().replace(PROMPT_ECHO_PUNCTUATION, ''))
        .filter((term) => term.length >= 2),
    ),
  );
  if (terms.length < 4) return false;
  // Detect partial prompt-list echoes: >= 4 distinct terms appearing in exact
  // prompt order while accounting for >= 80% of the normalized transcript.
  let cursor = 0;
  let orderedMatches = 0;
  let matchedChars = 0;
  for (const term of terms) {
    const idx = normTranscript.indexOf(term, cursor);
    if (idx >= 0) {
      orderedMatches += 1;
      matchedChars += term.length;
      cursor = idx + term.length;
    }
  }
  return orderedMatches >= 4 && matchedChars / normTranscript.length >= 0.8;
}

export function realtimeSocketUrl(base: URL, model: string, official?: RealtimeProtocol): string {
  const url = new URL(base);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.pathname = official === 'qwen-audio-realtime'
    ? '/api-ws/v1/realtime'
    : (url.pathname.replace(/\/+$/, '') || '/v1') + '/realtime';
  if (official !== 'glm-realtime') url.searchParams.set('model', model);
  return url.href;
}

export function realtimeHeaders(key: string, overrides?: Record<string, string>, deleted: readonly string[] = []) {
  const headers: Record<string, string> = {};
  const excluded =
    /^(authorization|proxy-authorization|cookie|host|connection|content-type|content-length|upgrade|sec-websocket-.*|x-api-key|api-key|xi-api-key|openai-beta|chatgpt-account-id|openai-account-id|originator|session_id)$/i;
  for (const [name, value] of Object.entries(overrides ?? {}))
    if (!excluded.test(name)) headers[name.toLowerCase()] = value;
  for (const name of deleted) delete headers[name.toLowerCase()];
  headers.authorization = `Bearer ${key}`;
  return headers;
}

const handoff = {
  name: 'handoff_task',
  description:
    'Dispatch work to this chat\'s agent (files, commands, logs, plugins, web, cross-task work). Pass delivery="steer" to inject mid-turn, or "queue" (default).',
  parameters: {
    type: 'object',
    properties: {
      request: {
        type: 'string',
        description: 'Faithful user request preserving exact names, paths, PRs, and time ranges.',
      },
      supplement: {
        type: 'string',
        description: 'Optional clues (task id/title, project).',
      },
      delivery: {
        type: 'string',
        enum: ['queue', 'steer'],
        description: '"steer" injects into active turn; "queue" (default) starts or enqueues.',
      },
    },
    required: ['request'],
    additionalProperties: false,
  },
};

const getChatStateTool = {
  name: 'get_chat_state',
  description:
    'Read live status, current action, steer/stop capability, pending queue (IDs/positions), and recent messages for this chat or another task (session_id).',
  parameters: {
    type: 'object',
    properties: {
      session_id: {
        type: 'string',
        description: 'Optional target task ID from list_tasks. Omit for current chat.',
      },
      limit: {
        type: 'integer',
        description: 'Recent message count (1-20 current, 1-15 other task).',
      },
    },
    additionalProperties: false,
  },
};

const listTasksTool = {
  name: 'list_tasks',
  description:
    'List visible tasks and Task Inbox with live status and optional keyword filter.',
  parameters: {
    type: 'object',
    properties: {
      view: {
        type: 'string',
        enum: ['inbox', 'working', 'needs_attention', 'snoozed', 'all'],
        description: 'Filter view: inbox, working, needs_attention, snoozed, or all (default).',
      },
      query: {
        type: 'string',
        description: 'Optional keyword filter.',
      },
      limit: {
        type: 'integer',
        description: 'Max tasks (1-20, default 10).',
      },
    },
    additionalProperties: false,
  },
};

const openTaskTool = {
  name: 'open_task',
  description: 'Switch the desktop window to another visible task without ending the call.',
  parameters: {
    type: 'object',
    properties: {
      session_id: {
        type: 'string',
        description: 'Target task ID from list_tasks.',
      },
    },
    required: ['session_id'],
    additionalProperties: false,
  },
};

const stopChatTool = {
  name: 'stop_chat',
  description: 'Gracefully stop the currently running turn in this chat.',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
};

const manageQueueTool = {
  name: 'manage_queue',
  description:
    'Manage pending queued messages: steer now, move to 0-based position, update text, or cancel.',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['steer', 'move', 'update', 'cancel'],
        description: 'Queue action.',
      },
      message_id: {
        type: 'string',
        description: 'Exact queued message ID.',
      },
      message: {
        type: 'string',
        description: 'New text (for action="update").',
      },
      position: {
        type: 'integer',
        description: '0-based target index (for action="move").',
      },
    },
    required: ['action', 'message_id'],
    additionalProperties: false,
  },
};

const fullCallTools = [
  handoff,
  getChatStateTool,
  listTasksTool,
  openTaskTool,
  stopChatTool,
  manageQueueTool,
] as const;

// GLM lacks call_id tagging and only tolerates a single tool per turn; keep a compact 4-tool set.
const compactCallTools = [handoff, getChatStateTool, stopChatTool, manageQueueTool] as const;

/** Stateful 16 → 24 kHz linear conversion. Fractional positions carry across capture frames. */
export class RealtimePcmResampler {
  private samples: number[] = [];
  private position = 0;
  convert(pcm: ArrayBuffer): Buffer {
    const view = new DataView(pcm);
    for (let i = 0; i < view.byteLength; i += 2) this.samples.push(view.getInt16(i, true));
    const output: number[] = [];
    while (this.position + 1 < this.samples.length) {
      const i = Math.floor(this.position),
        fraction = this.position - i;
      output.push(Math.round(this.samples[i] * (1 - fraction) + this.samples[i + 1] * fraction));
      this.position += 2 / 3;
    }
    const consumed = Math.floor(this.position);
    this.samples.splice(0, consumed);
    this.position -= consumed;
    const bytes = Buffer.alloc(output.length * 2);
    output.forEach((sample, i) => bytes.writeInt16LE(sample, i * 2));
    return bytes;
  }
}

type SessionOptions = { model: string; voice: string; speed?: number } & (
  | {
      kind: 'call';
      instructions: string;
      transcriptionModel?: string;
      transcriptionPrompt?: string;
      transcriptionLanguage?: string;
    }
  | { kind: 'preview' }
);

function normalizeTranscriptionLanguage(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim().toLowerCase();
  if (!trimmed || trimmed === 'auto') return undefined;
  const match = /^([a-z]{2})(?:[-_]|$)/.exec(trimmed);
  return match?.[1];
}

function sessionUpdate(protocol: RealtimeProtocol, options: SessionOptions) {
  const { model, voice } = options;
  const call = options.kind === 'call';
  const instructions = call ? { instructions: options.instructions } : {};
  const vad = { type: 'server_vad', silence_duration_ms: 850 };
  let session;
  switch (protocol) {
    case 'openai-realtime': {
      const transcriptionModel = call ? options.transcriptionModel?.trim() : undefined;
      const prompt = call ? options.transcriptionPrompt?.trim() : undefined;
      const language = call ? normalizeTranscriptionLanguage(options.transcriptionLanguage) : undefined;
      const range = realtimeSpeedRange(protocol);
      const speed =
        range &&
        typeof options.speed === 'number' &&
        Number.isFinite(options.speed) &&
        options.speed >= range.min &&
        options.speed <= range.max
          ? Math.round(options.speed * 100) / 100
          : undefined;
      session = {
        type: 'realtime', ...instructions, output_modalities: ['audio'],
        ...(call && { tools: fullCallTools.map((tool) => ({ type: 'function', ...tool })) }),
        audio: {
          input: call ? {
            format: { type: 'audio/pcm', rate: 24000 },
            noise_reduction: { type: 'near_field' },
            ...(transcriptionModel
              ? {
                  transcription: {
                    model: transcriptionModel,
                    ...(language ? { language } : {}),
                    ...(prompt ? { prompt } : {}),
                  },
                }
              : {}),
            turn_detection: { ...vad, create_response: true, interrupt_response: true },
          } : { turn_detection: null },
          output: {
            format: { type: 'audio/pcm', rate: 24000 },
            voice,
            ...(speed !== undefined ? { speed } : {}),
          },
        },
      };
      break;
    }
    case 'qwen-audio-realtime':
      session = {
        ...instructions, modalities: ['text', 'audio'], voice, output_audio_format: 'pcm',
        ...(call && {
          input_audio_format: 'pcm',
          tools: fullCallTools.map((tool) => ({ type: 'function', function: tool })),
        }),
        turn_detection: call ? { ...vad, threshold: 0.5 } : null,
      };
      break;
    case 'glm-realtime':
      session = {
        ...instructions, model, modalities: ['audio', 'text'], voice,
        input_audio_format: 'pcm16', output_audio_format: 'pcm',
        beta_fields: { chat_mode: 'audio', auto_search: false, greeting_config: { enable: false } },
        turn_detection: call ? { type: 'server_vad', create_response: false, interrupt_response: true }
          : { type: 'client_vad' },
        ...(call && { tools: compactCallTools.map((tool) => ({ type: 'function', ...tool })) }),
      };
      break;
  }
  return { type: 'session.update', session };
}

type WireEvent = Record<string, any>;

export type RealtimeToolRequest = {
  requestKey: string;
  wireId?: string;
  responseId: string;
  name: unknown;
  arguments: unknown;
};

function toolRequest(event: WireEvent, requestKey: string): RealtimeToolRequest {
  return {
    requestKey,
    wireId: typeof event.call_id === 'string' ? event.call_id : undefined,
    responseId: event.response_id,
    name: event.name,
    arguments: event.arguments,
  };
}

// Every socket (including previews) owns its codec state. Only normalized event names
// reach the session and playback consumers. Shared conversation semantics live there.
export class RealtimeProtocolAdapter {
  private readonly resampler?: RealtimePcmResampler;

  constructor(readonly protocol: RealtimeProtocol) {
    if (protocol === 'openai-realtime') this.resampler = new RealtimePcmResampler();
  }

  get untaggedToolResults() { return this.protocol === 'glm-realtime'; }
  get requestsUserResponses() { return this.protocol === 'glm-realtime'; }
  get supportsItemDeletion() { return this.protocol === 'openai-realtime'; }

  deleteItem(id: string) {
    return { type: 'conversation.item.delete', item_id: id };
  }

  checkCallAcknowledgement(event: WireEvent) {
    // A provider that enables automatic generation could attach its response to
    // a different explicit request. Never bind work under that configuration.
    if (this.requestsUserResponses && event.session?.turn_detection?.create_response === true)
      throw new Error('realtime_turn_detection_mismatch');
  }

  isIdleCancellation(code: unknown, requested: boolean) {
    return code === 'response_cancel_not_active' ||
      (this.protocol === 'glm-realtime' && requested && code === 'stop_task_error');
  }

  finishDiscardedItem(id: string) {
    if (this.protocol !== 'openai-realtime') return { type: 'conversation.item.delete', item_id: id };
  }

  interruptItem(id: string, output: { total: number; index: number; done: boolean }, playedMs: number) {
    if (this.protocol === 'openai-realtime' && output.total) return {
      type: 'conversation.item.truncate', item_id: id, content_index: output.index,
      audio_end_ms: Math.min(Math.floor(output.total / 48), Math.max(0, Math.floor(playedMs))),
    };
    if (output.done) return this.finishDiscardedItem(id);
  }

  start(options: SessionOptions) { return sessionUpdate(this.protocol, options); }

  encode(event: WireEvent) {
    return JSON.stringify(this.protocol === 'glm-realtime'
      ? { client_timestamp: Date.now(), ...event } : event);
  }

  decode(raw: string): WireEvent {
    const event = JSON.parse(raw);
    if (!event || typeof event.type !== 'string') throw new Error('invalid_event');
    switch (event.type) {
      case 'response.output_audio.delta': event.type = 'response.audio.delta'; break;
      case 'response.output_audio_transcript.delta': event.type = 'response.audio_transcript.delta'; break;
      case 'response.output_audio_transcript.done': event.type = 'response.audio_transcript.done'; break;
    }
    return event;
  }

  inputAudio(pcm: ArrayBuffer) {
    const bytes = this.resampler ? this.resampler.convert(pcm) : Buffer.from(pcm);
    return { bytes, durationMs: bytes.length / (this.resampler ? 48 : 32) };
  }

  // GLM acknowledges function outputs without a call_id. Wait for the complete
  // response and require one distinct output before any host work is dispatched.
  private pendingGlmTool?: { responseId: string; index: number; event: WireEvent };

  readTool(event: WireEvent): RealtimeToolRequest | undefined {
    if (!this.untaggedToolResults) return event.type === 'response.function_call_arguments.done'
      && typeof event.call_id === 'string' && typeof event.response_id === 'string'
      ? toolRequest(event, event.call_id) : undefined;
    if (event.type === 'response.function_call_arguments.done') {
      const index = event.output_index;
      if (typeof event.response_id !== 'string' || !Number.isSafeInteger(index) || index < 0)
        throw new Error('unbound_tool');
      const previous = this.pendingGlmTool;
      if (previous && (previous.responseId !== event.response_id || previous.index !== index ||
        previous.event.arguments !== event.arguments || previous.event.name !== event.name))
        throw new Error('ambiguous_tool');
      this.pendingGlmTool = { responseId: event.response_id, index, event };
    }
    if (event.type !== 'response.done' || !this.pendingGlmTool ||
      event.response?.id !== this.pendingGlmTool.responseId) return;
    const tool = this.pendingGlmTool;
    this.pendingGlmTool = undefined;
    if (event.response.status === 'completed')
      return toolRequest(tool.event, JSON.stringify([tool.responseId, tool.index]));
  }

  functionResult(wireId: string | undefined, result: boolean | Record<string, unknown>) {
    const payload =
      typeof result === 'boolean' ? { status: result ? 'accepted' : 'not_accepted' } : result;
    return { type: 'conversation.item.create', item: {
      type: 'function_call_output',
      ...(wireId !== undefined && { call_id: wireId }),
      output: JSON.stringify(payload),
    } };
  }

  /**
   * Build a `response.create` event. For host-initiated continuations on
   * OpenAI Realtime (function_call_output confirmations, taskResult or
   * taskProgress narration), disable tools at the protocol layer so the model
   * cannot re-invoke `handoff_task` during its own confirmation/narration turn.
   */
  createResponse(options?: { disableTools?: boolean }): Record<string, unknown> {
    if (this.protocol === 'openai-realtime' && options?.disableTools) {
      return { type: 'response.create', response: { tool_choice: 'none' } };
    }
    return { type: 'response.create' };
  }
}
