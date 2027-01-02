import {
  defaultGeminiLiveThinkingLevel,
  realtimeSpeedRange,
  type GeminiLiveThinkingLevel,
  type RealtimeProtocol,
} from '../../shared/realtimeVoice.js';

import { encodeOpenAILiveEvent, OpenAILiveBridge, openAILiveStart } from './openaiLive.js';
import { DashScopeRealtimeBridge } from './dashscopeRealtime.js';
import type { RealtimeConnection } from './realtimeModels.js';

const PROMPT_ECHO_PUNCTUATION = /[\s,，、.。;；:：!！?？"'`()（）[\]【】\-_/]+/g;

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
  if (official === 'gemini-live') {
    const version = /^\/(v1(?:beta|alpha))(?:\/|$)/.exec(url.pathname)?.[1] ?? 'v1beta';
    url.pathname = `/ws/google.ai.generativelanguage.${version}.GenerativeService.BidiGenerateContent`;
    url.search = '';
    return url.href;
  }
  url.pathname = official === 'qwen-audio-realtime'
    ? '/api-ws/v1/realtime'
    : (url.pathname.replace(/\/+$/, '') || '/v1') + '/realtime';
  if (official !== 'glm-realtime') url.searchParams.set('model', model);
  return url.href;
}

export function realtimeHeaders(
  key: string,
  overrides?: Record<string, string>,
  deleted: readonly string[] = [],
  protocol?: RealtimeProtocol,
) {
  const headers: Record<string, string> = {};
  const excluded =
    /^(authorization|proxy-authorization|cookie|host|connection|content-type|content-length|upgrade|sec-websocket-.*|x-api-key|x-goog-api-key|api-key|xi-api-key|openai-beta|chatgpt-account-id|openai-account-id|originator|session_id)$/i;
  for (const [name, value] of Object.entries(overrides ?? {}))
    if (!excluded.test(name)) headers[name.toLowerCase()] = value;
  for (const name of deleted) delete headers[name.toLowerCase()];
  if (protocol === 'gemini-live') {
    headers['x-goog-api-key'] = key;
  } else {
    headers.authorization = `Bearer ${key}`;
  }
  return headers;
}

export function withRealtimeGatewayLocale(binding: RealtimeConnection, locale?: string): RealtimeConnection {
  const tag = locale?.trim().replaceAll('_', '-');
  if (
    binding.protocol === 'openai-live' ||
    (binding.protocol !== 'openai-realtime' && !binding.gatewayNative) ||
    binding.diagnostics?.credentialSource !== 'gateway' ||
    !tag || !/^[a-z]{1,8}(?:-[a-z0-9]{1,8})*$/i.test(tag)
  ) {
    return binding;
  }
  return { ...binding, headers: { ...binding.headers, 'Accept-Language': tag } };
}

export const DEFAULT_REALTIME_VAD_SILENCE_MS = 1_200;

const handoff = {
  name: 'handoff_task',
  description:
    'Dispatch a NEW user instruction/task to this chat\'s agent (files, commands, logs, plugins, web, cross-task). Use delivery="steer" for a new mid-turn instruction while busy, or "queue" (default). Never use manage_queue for new instructions.',
  parameters: {
    type: 'object',
    properties: {
      request: {
        type: 'string',
        description:
          'Faithful user request preserving exact names, paths, PRs, time ranges, and action boundaries (execute/send now vs draft/confirm first).',
      },
      supplement: {
        type: 'string',
        description: 'Optional clues (task id/title, project).',
      },
      delivery: {
        type: 'string',
        enum: ['queue', 'steer'],
        description: '"steer" injects a new instruction into active turn; "queue" (default) starts or enqueues.',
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
    'Modify or promote an EXISTING pending queued message by exact message_id. Never use for new instructions (use handoff_task delivery="steer").',
  parameters: {
    type: 'object',
    properties: {
      action: {
        type: 'string',
        enum: ['promote', 'move', 'update', 'cancel'],
        description: 'Queue action: promote (run existing item now), move, update, or cancel.',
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

const compactCallTools = [handoff, getChatStateTool, stopChatTool, manageQueueTool] as const;

function toGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof schema.type === 'string') out.type = schema.type.toUpperCase();
  if (typeof schema.description === 'string') out.description = schema.description;
  if (Array.isArray(schema.enum)) out.enum = schema.enum;
  if (Array.isArray(schema.required)) out.required = schema.required;
  if (schema.properties && typeof schema.properties === 'object') {
    const props: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(
      schema.properties as Record<string, Record<string, unknown>>,
    )) {
      props[key] = toGeminiSchema(value);
    }
    out.properties = props;
  }
  return out;
}

function buildGeminiFunctionDeclarations() {
  return fullCallTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: toGeminiSchema(tool.parameters as Record<string, unknown>),
  }));
}

function mapGeminiUsage(raw: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof raw.totalTokenCount === 'number' ? { total_tokens: raw.totalTokenCount } : {}),
    ...(typeof raw.promptTokenCount === 'number' ? { input_tokens: raw.promptTokenCount } : {}),
    ...(typeof raw.responseTokenCount === 'number'
      ? { output_tokens: raw.responseTokenCount }
      : {}),
    ...(typeof raw.cachedContentTokenCount === 'number'
      ? { input_token_details: { cached_tokens: raw.cachedContentTokenCount } }
      : {}),
    ...(typeof raw.thoughtsTokenCount === 'number'
      ? { thoughts_tokens: raw.thoughtsTokenCount }
      : {}),
  };
}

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

type SessionOptions = {
  model: string;
  voice: string;
  speed?: number;
  speedRange?: { min: number; max: number };
  toolsSupported?: boolean;
  thinkingLevel?: GeminiLiveThinkingLevel;
} & (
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
  const vad = { type: 'server_vad', silence_duration_ms: DEFAULT_REALTIME_VAD_SILENCE_MS };
  let session;
  switch (protocol) {
    case 'openai-realtime': {
      const transcriptionModel = call ? options.transcriptionModel?.trim() : undefined;
      const prompt = call ? options.transcriptionPrompt?.trim() : undefined;
      const language = call ? normalizeTranscriptionLanguage(options.transcriptionLanguage) : undefined;
      const range = options.speedRange ?? realtimeSpeedRange(protocol);
      const speed =
        range &&
        typeof options.speed === 'number' &&
        Number.isFinite(options.speed) &&
        options.speed >= range.min &&
        options.speed <= range.max
          ? options.speedRange ? options.speed : Math.round(options.speed * 100) / 100
          : undefined;
      session = {
        type: 'realtime', ...instructions, output_modalities: ['audio'],
        ...(call && { tools: options.toolsSupported === false ? [] : fullCallTools.map((tool) => ({ type: 'function', ...tool })) }),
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
            ...(voice ? { voice } : {}),
            ...(speed !== undefined ? { speed } : {}),
          },
        },
      };
      break;
    }
    case 'qwen-audio-realtime': {
      const speed = options.speed;
      const range = options.speedRange;
      session = {
        ...instructions,
        modalities: ['text', 'audio'],
        output_audio_format: 'pcm',
        ...(voice ? { voice } : {}),
        ...(speed !== undefined &&
        range &&
        Number.isFinite(speed) &&
        speed >= range.min &&
        speed <= range.max
          ? { speech_rate: speed }
          : {}),
        ...(call && {
          input_audio_format: 'pcm',
          tools:
            options.toolsSupported === false
              ? []
              : fullCallTools.map((tool) => ({ type: 'function', function: tool })),
        }),
        turn_detection: call ? { ...vad, threshold: 0.5 } : null,
      };
      break;
    }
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
    case 'gemini-live': {
      const modelResource = model.startsWith('models/') ? model : `models/${model}`;
      const thinkingLevel = options.thinkingLevel ?? defaultGeminiLiveThinkingLevel(model);
      return {
        setup: {
          model: modelResource,
          generationConfig: {
            responseModalities: ['AUDIO'],
            speechConfig: {
              voiceConfig: {
                prebuiltVoiceConfig: { voiceName: voice },
              },
            },
            ...(thinkingLevel ? { thinkingConfig: { thinkingLevel } } : {}),
          },
          outputAudioTranscription: {},
          ...(call
            ? {
                inputAudioTranscription: {},
                systemInstruction: { parts: [{ text: options.instructions }] },
                tools: [{ functionDeclarations: buildGeminiFunctionDeclarations() }],
              }
            : {}),
        },
      };
    }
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

export type RealtimeProtocolAdapterOptions = {
  gatewayNative?: boolean;
  locale?: string;
  onLiveCaptionBoundary?(events: WireEvent[]): void;
};

export class RealtimeProtocolAdapter {
  readonly gatewayNative: boolean;
  private readonly resampler?: RealtimePcmResampler;
  readonly openAILive?: OpenAILiveBridge;
  private readonly dashScope?: DashScopeRealtimeBridge;
  private geminiModel?: string;
  private geminiSeq = 0;
  private geminiUserInputSeq = 0;
  private geminiUserInput?: {
    id: string;
    committed: boolean;
    text: string;
    finished?: boolean;
    responseEnded?: boolean;
  };
  private geminiActiveResponseId: string | null = null;
  private geminiActiveItemId: string | null = null;
  private geminiAssistantTranscript = '';
  private geminiExpectingExplicitTurn = false;
  private geminiPendingUsage: Record<string, unknown> | null = null;

  constructor(readonly protocol: RealtimeProtocol, options?: RealtimeProtocolAdapterOptions) {
    this.gatewayNative = Boolean(options?.gatewayNative);
    if (protocol === 'openai-realtime' || protocol === 'openai-live') this.resampler = new RealtimePcmResampler();
    if (protocol === 'openai-live') this.openAILive = new OpenAILiveBridge(options?.onLiveCaptionBoundary);
    if (protocol === 'qwen-audio-realtime') {
      this.dashScope = new DashScopeRealtimeBridge(options?.locale);
    }
  }

  get isGeminiLive() { return this.protocol === 'gemini-live'; }
  get isDashScope() { return this.protocol === 'qwen-audio-realtime'; }
  get dashScopeBridge() { return this.dashScope; }
  get untaggedToolResults() { return this.protocol === 'glm-realtime'; }
  get requestsUserResponses() { return this.protocol === 'glm-realtime'; }
  get supportsItemDeletion() {
    return this.protocol === 'openai-realtime' || this.protocol === 'qwen-audio-realtime';
  }

  deleteItem(id: string) {
    return { type: 'conversation.item.delete', item_id: id };
  }

  dashScopeMessage(role: 'system' | 'user' | 'assistant', text: string) {
    return {
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role,
        content: [{ type: role === 'assistant' ? 'output_text' : 'input_text', text }],
      },
    };
  }

  checkCallAcknowledgement(event: WireEvent) {
    if (this.requestsUserResponses && event.session?.turn_detection?.create_response === true)
      throw new Error('realtime_turn_detection_mismatch');
  }

  isIdleCancellation(code: unknown, requested: boolean) {
    return code === 'response_cancel_not_active' ||
      (this.protocol === 'glm-realtime' && requested && code === 'stop_task_error');
  }

  finishDiscardedItem(id: string) {
    if (this.protocol === 'qwen-audio-realtime' || this.protocol === 'glm-realtime')
      return { type: 'conversation.item.delete', item_id: id };
  }

  interruptItem(id: string, output: { total: number; index: number; done: boolean }, playedMs: number) {
    if (this.protocol === 'openai-realtime' && output.total) return {
      type: 'conversation.item.truncate', item_id: id, content_index: output.index,
      audio_end_ms: Math.min(Math.floor(output.total / 48), Math.max(0, Math.floor(playedMs))),
    };
    if (output.done) return this.finishDiscardedItem(id);
  }

  start(options: SessionOptions) {
    if (this.openAILive) {
      return openAILiveStart(options.model, options.voice, options.kind === 'call' ? options.instructions : undefined);
    }
    if (this.protocol === 'gemini-live') {
      this.geminiModel = options.model.replace(/^models\//, '');
    }
    return sessionUpdate(this.protocol, options);
  }

  encodeEvents(event: WireEvent, options?: { historyReplay?: boolean }): string[] {
    if (this.dashScope) {
      return this.dashScope.prepareOutgoing(event, options).map((frame) => JSON.stringify(frame));
    }
    const encoded = this.encode(event);
    return encoded === null ? [] : [encoded];
  }

  encode(event: WireEvent): string | null {
    if (this.openAILive) return encodeOpenAILiveEvent(event);
    if (this.dashScope) {
      return this.encodeEvents(event).at(-1) ?? null;
    }
    if (this.protocol === 'gemini-live') {
      if (event.setup) return JSON.stringify(event);
      if (event.type === 'input_audio_buffer.append' && typeof event.audio === 'string') {
        return JSON.stringify({
          realtimeInput: {
            audio: {
              mimeType: 'audio/pcm;rate=16000',
              data: event.audio,
            },
          },
        });
      }
      if (event.type === 'input_audio_buffer.commit') {
        return JSON.stringify({ realtimeInput: { audioStreamEnd: true } });
      }
      if (event.type === 'gemini.client_content' && typeof event.text === 'string') {
        if (event.turnComplete) this.geminiExpectingExplicitTurn = true;
        return JSON.stringify({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: event.text }] }],
            turnComplete: Boolean(event.turnComplete),
          },
        });
      }
      if (event.type === 'gemini.tool_response' && Array.isArray(event.functionResponses)) {
        this.geminiExpectingExplicitTurn = true;
        return JSON.stringify({
          toolResponse: { functionResponses: event.functionResponses },
        });
      }
      if (
        event.type === 'response.cancel' ||
        event.type === 'conversation.item.truncate' ||
        event.type === 'conversation.item.delete' ||
        event.type === 'response.create'
      ) {
        return null;
      }
      return JSON.stringify(event);
    }
    return JSON.stringify(this.protocol === 'glm-realtime'
      ? { client_timestamp: Date.now(), ...event } : event);
  }

  decodeIncoming(raw: string): { events: WireEvent[]; rawTypes: string[] } {
    if (this.openAILive) {
      const event: unknown = JSON.parse(raw);
      if (!event || typeof event !== 'object' || !('type' in event) || typeof event.type !== 'string') {
        throw new Error('invalid_event');
      }
      return { events: this.openAILive.consume(event), rawTypes: [event.type] };
    }
    if (this.protocol === 'gemini-live') {
      const msg = JSON.parse(raw);
      if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
        throw new Error('invalid_event');
      }
      const rawTypes: string[] = [];
      if (msg.setupComplete) rawTypes.push('gemini.setupComplete');
      if (msg.goAway) rawTypes.push('gemini.goAway');
      if (msg.toolCallCancellation) rawTypes.push('gemini.toolCallCancellation');
      if (msg.toolCall) rawTypes.push('gemini.toolCall');
      if (msg.voiceActivity) rawTypes.push('gemini.voiceActivity');
      if (msg.serverContent && typeof msg.serverContent === 'object') {
        const sc = msg.serverContent as Record<string, unknown>;
        if (sc.interrupted === true) rawTypes.push('gemini.serverContent.interrupted');
        if (sc.modelTurn) rawTypes.push('gemini.serverContent.modelTurn');
        if (sc.outputTranscription) rawTypes.push('gemini.serverContent.outputTranscription');
        if (sc.inputTranscription) rawTypes.push('gemini.serverContent.inputTranscription');
        if (sc.turnComplete) rawTypes.push('gemini.serverContent.turnComplete');
        if (!rawTypes.some((t) => t.startsWith('gemini.serverContent.'))) {
          rawTypes.push('gemini.serverContent');
        }
      }
      if (msg.usageMetadata && !rawTypes.length) rawTypes.push('gemini.usageMetadata');
      return { events: this.decodeGeminiPayload(msg), rawTypes };
    }
    const { event, rawType } = this.parseWireEventWithRawType(raw);
    if (this.dashScope) {
      return { events: this.dashScope.handleIncoming(event), rawTypes: [rawType] };
    }
    return { events: [event], rawTypes: [rawType] };
  }

  decodeEvents(raw: string): WireEvent[] {
    return this.decodeIncoming(raw).events;
  }

  private finishGeminiTranscription(out: WireEvent[], allowUnmarked: boolean): void {
    const input = this.geminiUserInput;
    if (!input?.committed || !(input.finished ?? allowUnmarked)) return;
    const transcript = input.text.trim();
    if (!transcript && !input.finished) return;
    out.push({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: input.id,
      transcript,
    });
    this.geminiUserInput = undefined;
  }

  private ensureGeminiResponse(out: WireEvent[]): void {
    if (this.geminiActiveResponseId) return;
    if (!this.geminiExpectingExplicitTurn) {
      if (this.geminiUserInput?.responseEnded) this.geminiUserInput = undefined;
      const input = this.geminiUserInput ??= {
        id: `gusr_${++this.geminiUserInputSeq}`,
        committed: false,
        text: '',
      };
      if (!input.committed) {
        input.committed = true;
        out.push({ type: 'input_audio_buffer.speech_stopped', item_id: input.id });
        out.push({ type: 'input_audio_buffer.committed', item_id: input.id });
        this.finishGeminiTranscription(out, true);
      }
    }
    this.geminiExpectingExplicitTurn = false;
    this.geminiSeq += 1;
    this.geminiActiveResponseId = `gemini_resp_${this.geminiSeq}`;
    this.geminiActiveItemId = `gemini_msg_${this.geminiSeq}`;
    this.geminiAssistantTranscript = '';
    out.push({ type: 'response.created', response: { id: this.geminiActiveResponseId } });
    out.push({
      type: 'response.output_item.added',
      response_id: this.geminiActiveResponseId,
      item: { type: 'message', id: this.geminiActiveItemId },
    });
  }

  private decodeGeminiPayload(msg: Record<string, any>): WireEvent[] {
    const out: WireEvent[] = [];
    if (msg.setupComplete) {
      out.push({
        type: 'session.updated',
        session: { model: this.geminiModel ?? 'gemini-live' },
      });
      return out;
    }
    if (msg.goAway) {
      out.push({ type: 'gemini.go_away', timeLeft: msg.goAway.timeLeft });
      return out;
    }
    if (msg.toolCallCancellation) {
      out.push({
        type: 'gemini.tool_call_cancellation',
        ids: Array.isArray(msg.toolCallCancellation.ids)
          ? msg.toolCallCancellation.ids.filter((id: unknown): id is string => typeof id === 'string')
          : [],
      });
    }
    if (msg.usageMetadata && typeof msg.usageMetadata === 'object') {
      this.geminiPendingUsage = mapGeminiUsage(msg.usageMetadata as Record<string, unknown>);
    }

    const serverContent =
      msg.serverContent && typeof msg.serverContent === 'object' ? msg.serverContent : undefined;

    const activity = msg.voiceActivity?.type ?? msg.voiceActivity?.voiceActivityType;
    if (this.geminiUserInput?.committed &&
        (activity === 'ACTIVITY_START' || serverContent?.interrupted === true)) {
      this.geminiUserInput = undefined;
    }
    if (serverContent?.interrupted === true) {
      if (this.geminiActiveResponseId) {
        out.push({
          type: 'response.done',
          response: { id: this.geminiActiveResponseId, status: 'cancelled' },
        });
        this.geminiActiveResponseId = null;
        this.geminiActiveItemId = null;
        this.geminiAssistantTranscript = '';
      }
      out.push({ type: 'gemini.interrupted' });
    }

    const inputTranscription = serverContent?.inputTranscription;
    const inputText = inputTranscription?.text;
    if (typeof inputText === 'string' && inputText.length > 0) {
      if (!this.geminiUserInput) {
        this.geminiUserInput = {
          id: `gusr_${++this.geminiUserInputSeq}`,
          committed: false,
          text: '',
        };
        out.push({ type: 'input_audio_buffer.speech_started', item_id: this.geminiUserInput.id });
      }
      this.geminiUserInput.text += inputText;
    }
    if (inputTranscription && this.geminiUserInput) {
      if (typeof inputTranscription.finished === 'boolean') {
        this.geminiUserInput.finished = inputTranscription.finished;
      }
      this.finishGeminiTranscription(out, Boolean(this.geminiUserInput.responseEnded));
    }

    const parts = serverContent?.modelTurn?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts) {
        const data = part?.inlineData?.data;
        if (typeof data === 'string' && data.length > 0) {
          this.ensureGeminiResponse(out);
          out.push({
            type: 'response.audio.delta',
            response_id: this.geminiActiveResponseId,
            item_id: this.geminiActiveItemId,
            content_index: 0,
            delta: data,
          });
        }
      }
    }

    const outputTr = serverContent?.outputTranscription?.text;
    if (typeof outputTr === 'string' && outputTr.length > 0) {
      this.ensureGeminiResponse(out);
      this.geminiAssistantTranscript += outputTr;
      out.push({
        type: 'response.audio_transcript.delta',
        response_id: this.geminiActiveResponseId,
        item_id: this.geminiActiveItemId,
        content_index: 0,
        delta: outputTr,
      });
    }

    const functionCalls = msg.toolCall?.functionCalls;
    if (Array.isArray(functionCalls) && functionCalls.length > 0) {
      this.ensureGeminiResponse(out);
      if (this.geminiAssistantTranscript.trim()) {
        out.push({
          type: 'response.audio_transcript.done',
          response_id: this.geminiActiveResponseId,
          item_id: this.geminiActiveItemId,
          content_index: 0,
          transcript: this.geminiAssistantTranscript.trim(),
        });
        this.geminiAssistantTranscript = '';
      }
      const outputArr: Array<Record<string, unknown>> = [];
      for (const fc of functionCalls) {
        const callId =
          typeof fc?.id === 'string' && fc.id.trim() ? fc.id : `gfc_${++this.geminiSeq}`;
        const name = typeof fc?.name === 'string' ? fc.name : 'invalid';
        const args = fc?.args && typeof fc.args === 'object' ? fc.args : {};
        outputArr.push({ type: 'function_call', name, call_id: callId });
        out.push({
          type: 'response.function_call_arguments.done',
          response_id: this.geminiActiveResponseId,
          call_id: callId,
          name,
          arguments: JSON.stringify(args),
        });
      }
      const usage = this.geminiPendingUsage ?? undefined;
      this.geminiPendingUsage = null;
      out.push({
        type: 'response.done',
        response: {
          id: this.geminiActiveResponseId,
          status: 'completed',
          output: outputArr,
          ...(usage ? { usage } : {}),
        },
      });
      this.geminiActiveResponseId = null;
      this.geminiActiveItemId = null;
      return out;
    }

    if (serverContent?.turnComplete) {
      if (this.geminiUserInput?.committed && serverContent.interactionStatus !== 'IN_PROGRESS') {
        this.geminiUserInput.responseEnded = true;
        this.finishGeminiTranscription(out, true);
      }
      if (this.geminiActiveResponseId) {
        if (this.geminiAssistantTranscript.trim()) {
          out.push({
            type: 'response.audio_transcript.done',
            response_id: this.geminiActiveResponseId,
            item_id: this.geminiActiveItemId,
            content_index: 0,
            transcript: this.geminiAssistantTranscript.trim(),
          });
        }
        const usage = this.geminiPendingUsage ?? undefined;
        this.geminiPendingUsage = null;
        out.push({
          type: 'response.done',
          response: {
            id: this.geminiActiveResponseId,
            status: 'completed',
            ...(usage ? { usage } : {}),
          },
        });
        this.geminiActiveResponseId = null;
        this.geminiActiveItemId = null;
        this.geminiAssistantTranscript = '';
      } else if (this.geminiPendingUsage) {
        out.push({ type: 'gemini.usage', usage: this.geminiPendingUsage });
        this.geminiPendingUsage = null;
      }
    }

    return out;
  }

  private parseWireEventWithRawType(raw: string): { event: WireEvent; rawType: string } {
    const event = JSON.parse(raw);
    if (!event || typeof event.type !== 'string') throw new Error('invalid_event');
    const rawType = event.type;
    switch (event.type) {
      case 'response.output_audio.delta': event.type = 'response.audio.delta'; break;
      case 'response.output_audio_transcript.delta': event.type = 'response.audio_transcript.delta'; break;
      case 'response.output_audio_transcript.done': event.type = 'response.audio_transcript.done'; break;
    }
    return { event, rawType };
  }

  decode(raw: string): WireEvent {
    const { events } = this.decodeIncoming(raw);
    if (this.protocol === 'gemini-live') {
      return events[0] ?? { type: 'gemini.noop' };
    }
    if (this.dashScope) {
      return events[0] ?? { type: 'dashscope.noop' };
    }
    return events[0]!;
  }

  inputAudio(pcm: ArrayBuffer) {
    const bytes = this.resampler ? this.resampler.convert(pcm) : Buffer.from(pcm);
    return { bytes, durationMs: bytes.length / (this.resampler ? 48 : 32) };
  }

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

  createResponse(options?: { disableTools?: boolean }): Record<string, unknown> {
    if (this.protocol === 'openai-realtime' && options?.disableTools) {
      return { type: 'response.create', response: { tool_choice: 'none' } };
    }
    return { type: 'response.create' };
  }
}
