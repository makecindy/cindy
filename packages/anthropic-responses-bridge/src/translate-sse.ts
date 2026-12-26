import { mapUsage } from './usage.js';

export interface AnthropicSseEvent {
  event: string;
  data: Record<string, unknown>;
  explicitEmptyRefusal?: true;
}

type BlockKind = 'thinking' | 'message' | 'function_call';

interface BlockState {
  blockIndex: number;
  kind: BlockKind;
  opened: boolean;
  argsSent?: number;
  pending?: string;
  refusals?: Map<number, string>;
  summaryIndex?: number;
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
}

const DEFERRABLE_TYPES = new Set([
  'response.output_item.added',
  'response.output_text.delta',
  'response.refusal.delta',
  'response.refusal.done',
  'response.reasoning_summary_text.delta',
  'response.function_call_arguments.delta',
  'response.output_item.done',
]);

const PREMATURE_MAX_TOKENS_OUTPUT_CEILING = 64;
const PREMATURE_MAX_TOKENS_MIN_REQUESTED = 256;
const PREMATURE_MAX_TOKENS_THINKING_CHAR_CEILING = PREMATURE_MAX_TOKENS_OUTPUT_CEILING * 4;

export class SseTranslator {
  private messageStarted = false;
  private emptyRefusalOrigin: string | null | false = null;
  private finished = false;
  private nextBlockIndex = 0;
  private hasVisibleText = false;
  private hasToolUse = false;
  private thinkingChars = 0;
  private blocks = new Map<number, BlockState>();
  private openOutputIndex: number | null = null;
  private model: string;
  private readonly serviceTier?: string;
  private readonly modelPinned: boolean;
  private readonly signaturePrefix: string;
  private readonly requestedMaxTokens?: number;

  constructor(model: string, serviceTier?: string, reasoningNamespace?: string, requestedMaxTokens?: number) {
    this.model = model;
    this.serviceTier = serviceTier;
    this.modelPinned = model.length > 0;
    const slash = model.indexOf('/');
    this.signaturePrefix = reasoningNamespace ?? (slash > 0 ? model.slice(0, slash + 1) : '');
    this.requestedMaxTokens = typeof requestedMaxTokens === 'number' && Number.isFinite(requestedMaxTokens) && requestedMaxTokens > 0
      ? Math.floor(requestedMaxTokens)
      : undefined;
  }

  private deferred: unknown[] = [];

  private openBlockIsUninterruptible(): boolean {
    if (this.openOutputIndex === null) return false;
    const kind = this.blocks.get(this.openOutputIndex)?.kind;
    return kind === 'function_call' || kind === 'thinking';
  }

  push(ev: unknown): AnthropicSseEvent[] {
    const e = asRecord(ev);
    const type = typeof e.type === 'string' ? e.type : '';
    const out: AnthropicSseEvent[] = [];

    if (type === 'response.created' || type === 'response.in_progress' || type === 'response.queued') {
      const response = asRecord(e.response);
      const { id, output } = response;
      const empty = output === undefined || (Array.isArray(output) && output.length === 0);
      this.emptyRefusalOrigin = empty && response.error == null && typeof id === 'string' && id.trim().length > 0
        && (this.emptyRefusalOrigin === null || this.emptyRefusalOrigin === id) ? id : false;
    } else if (type !== 'response.incomplete' && type !== 'response.completed') {
      this.emptyRefusalOrigin = false;
    }

    if (this.shouldDefer(e, type)) {
      this.deferred.push(ev);
      return out;
    }
    this.handleEvent(e, type, out);
    this.drainDeferred(out, false);
    return out;
  }

  private shouldDefer(e: Record<string, unknown>, type: string): boolean {
    if (!DEFERRABLE_TYPES.has(type)) return false;
    if (!this.openBlockIsUninterruptible()) return false;
    const outputIndex = typeof e.output_index === 'number' ? e.output_index : null;
    return outputIndex !== this.openOutputIndex;
  }

  private drainDeferred(out: AnthropicSseEvent[], force: boolean): void {
    for (;;) {
      if (this.deferred.length === 0) return;
      let idx = -1;
      if (force) {
        idx = 0;
      } else {
        for (let i = 0; i < this.deferred.length; i++) {
          const e = asRecord(this.deferred[i]);
          if (!this.shouldDefer(e, typeof e.type === 'string' ? e.type : '')) { idx = i; break; }
        }
        if (idx < 0) return;
      }
      const e = asRecord(this.deferred.splice(idx, 1)[0]);
      this.handleEvent(e, typeof e.type === 'string' ? e.type : '', out);
    }
  }

  private handleEvent(e: Record<string, unknown>, type: string, out: AnthropicSseEvent[]): void {
    if (!type && e.error && typeof e.error === 'object') {
      this.onFailed(e, out);
      return;
    }
    switch (type) {
      case 'response.created':
      case 'response.in_progress': {
        this.ensureMessageStart(e, out);
        break;
      }
      case 'response.output_item.added': {
        this.onItemAdded(e, out);
        break;
      }
      case 'response.output_text.delta': {
        this.onTextDelta(e, out);
        break;
      }
      case 'response.refusal.delta':
      case 'response.refusal.done': {
        this.onRefusal(e, out);
        break;
      }
      case 'response.reasoning_summary_text.delta': {
        this.onReasoningSummaryDelta(e, out);
        break;
      }
      case 'response.function_call_arguments.delta': {
        this.onFunctionArgsDelta(e, out);
        break;
      }
      case 'response.output_item.done': {
        this.onItemDone(e, out);
        break;
      }
      case 'response.completed':
      case 'response.incomplete': {
        this.onCompleted(e, out);
        break;
      }
      case 'response.failed':
      case 'error': {
        this.onFailed(e, out);
        break;
      }
      default:
        break;
    }
  }

  fail(message: string): AnthropicSseEvent[] {
    if (this.finished) return [];
    const out: AnthropicSseEvent[] = [];
    this.emitFailure(message, out);
    return out;
  }

  finish(): AnthropicSseEvent[] {
    if (this.finished) return [];
    return this.fail('upstream stream ended before response.completed (stream_truncated)');
  }

  pushJson(raw: unknown): AnthropicSseEvent[] {
    const response = asRecord(raw);
    if (Object.keys(response).length === 0) {
      return this.fail('upstream returned an invalid Responses JSON object');
    }
    if (response.status === 'failed' || response.error) {
      return this.push({ type: 'response.failed', response });
    }
    if (response.status !== 'completed' && response.status !== 'incomplete') {
      return this.fail('upstream returned a non-terminal Responses JSON object');
    }

    const out: AnthropicSseEvent[] = [];
    out.push(...this.push({ type: 'response.created', response }));
    const output = Array.isArray(response.output) ? response.output : [];
    for (let outputIndex = 0; outputIndex < output.length; outputIndex += 1) {
      const item = asRecord(output[outputIndex]);
      const itemType = typeof item.type === 'string' ? item.type : '';
      out.push(...this.push({ type: 'response.output_item.added', output_index: outputIndex, item }));

      if (itemType === 'message') {
        const content = Array.isArray(item.content) ? item.content : [];
        for (const partValue of content) {
          const part = asRecord(partValue);
          if (part.type !== 'output_text' && part.type !== 'refusal') continue;
          const delta = part.type === 'refusal' ? part.refusal : part.text;
          out.push(...this.push({ type: 'response.output_text.delta', output_index: outputIndex, delta }));
        }
      } else if (itemType === 'reasoning') {
        const summary = Array.isArray(item.summary) ? item.summary : [];
        for (const [summaryIndex, partValue] of summary.entries()) {
          const part = asRecord(partValue);
          if (part.type === 'summary_text' && typeof part.text === 'string') {
            out.push(...this.push({
              type: 'response.reasoning_summary_text.delta',
              output_index: outputIndex,
              summary_index: summaryIndex,
              delta: part.text,
            }));
          }
        }
      } else if (itemType === 'function_call' && typeof item.arguments === 'string') {
        out.push(...this.push({
          type: 'response.function_call_arguments.delta',
          output_index: outputIndex,
          delta: item.arguments,
        }));
      }

      out.push(...this.push({ type: 'response.output_item.done', output_index: outputIndex, item }));
    }

    const status = response.status === 'incomplete' ? 'response.incomplete' : 'response.completed';
    out.push(...this.push({ type: status, response }));
    return out;
  }

  private ensureMessageStart(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    if (this.messageStarted) return;
    const resp = asRecord(e.response);
    const id = typeof resp.id === 'string' ? resp.id : `msg_${Date.now()}`;
    if (!this.modelPinned && typeof resp.model === 'string' && resp.model) this.model = resp.model;
    this.messageStarted = true;
    out.push({
      event: 'message_start',
      data: {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model: this.model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
            ...(this.serviceTier !== undefined ? { service_tier: this.serviceTier } : {}),
          },
        },
      },
    });
  }

  private closeOpenBlockForOtherItem(outputIndex: number, out: AnthropicSseEvent[]): void {
    if (this.openOutputIndex === null || this.openOutputIndex === outputIndex) return;
    const st = this.blocks.get(this.openOutputIndex);
    if (st?.opened) {
      out.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: st.blockIndex } });
      st.opened = false;
    }
    this.openOutputIndex = null;
  }

  private onItemAdded(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    this.ensureMessageStart(e, out);
    const outputIndex = typeof e.output_index === 'number' ? e.output_index : this.blocks.size;
    if (this.blocks.has(outputIndex)) return;
    const item = asRecord(e.item);
    const itemType = typeof item.type === 'string' ? item.type : '';

    if (itemType === 'reasoning') {
      this.blocks.set(outputIndex, { blockIndex: -1, kind: 'thinking', opened: false });
    } else if (itemType === 'message') {
      this.blocks.set(outputIndex, { blockIndex: -1, kind: 'message', opened: false });
    } else if (itemType === 'function_call') {
      this.closeOpenBlockForOtherItem(outputIndex, out);
      const blockIndex = this.nextBlockIndex++;
      this.blocks.set(outputIndex, { blockIndex, kind: 'function_call', opened: true, argsSent: 0 });
      this.openOutputIndex = outputIndex;
      this.hasToolUse = true;
      out.push({
        event: 'content_block_start',
        data: {
          type: 'content_block_start',
          index: blockIndex,
          content_block: {
            type: 'tool_use',
            id: typeof item.call_id === 'string' ? item.call_id : String(item.id ?? `call_${blockIndex}`),
            name: typeof item.name === 'string' ? item.name : '',
            input: {},
          },
        },
      });
    }
  }

  private onRefusal(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    if (typeof e.output_index !== 'number') return;
    const st = this.blocks.get(e.output_index);
    if (st?.kind !== 'message') return;
    const index = typeof e.content_index === 'number' ? e.content_index : 0;
    const done = e.type === 'response.refusal.done';
    const text = done ? e.refusal : e.delta;
    if (typeof text !== 'string' || !text) return;
    const refusals = st.refusals ??= new Map<number, string>();
    const sent = refusals.get(index) ?? '';
    if (done && !text.startsWith(sent)) return;
    const delta = done ? text.slice(sent.length) : text;
    if (!delta) return;
    refusals.set(index, sent + delta);
    this.onTextDelta({ output_index: e.output_index, delta }, out);
  }

  private onTextDelta(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    const outputIndex = typeof e.output_index === 'number' ? e.output_index : -1;
    const st = this.blocks.get(outputIndex);
    const delta = typeof e.delta === 'string' ? e.delta : '';
    if (!st || st.kind !== 'message') return;
    if (!delta) return;
    if (!st.opened) {
      const pending = (st.pending ?? '') + delta;
      if (pending.trim().length === 0) {
        st.pending = pending;
        return;
      }
      st.pending = undefined;
      this.closeOpenBlockForOtherItem(outputIndex, out);
      st.blockIndex = this.nextBlockIndex++;
      st.opened = true;
      this.hasVisibleText = true;
      this.openOutputIndex = outputIndex;
      out.push({
        event: 'content_block_start',
        data: { type: 'content_block_start', index: st.blockIndex, content_block: { type: 'text', text: '' } },
      });
      out.push({
        event: 'content_block_delta',
        data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'text_delta', text: pending } },
      });
      return;
    }
    out.push({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'text_delta', text: delta } },
    });
  }

  private onReasoningSummaryDelta(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    const outputIndex = typeof e.output_index === 'number' ? e.output_index : -1;
    const st = this.blocks.get(outputIndex);
    const text = typeof e.delta === 'string' ? e.delta : '';
    if (!st || st.kind !== 'thinking') return;
    this.thinkingChars += text.length;
    const summaryIndex = typeof e.summary_index === 'number' ? e.summary_index : st.summaryIndex;
    const startsNextPart = text.length > 0 && st.opened
      && st.summaryIndex !== undefined && summaryIndex !== st.summaryIndex;
    if (text) st.summaryIndex = summaryIndex;
    const delta = startsNextPart ? `\n\n${text}` : text;
    if (!st.opened) {
      this.closeOpenBlockForOtherItem(outputIndex, out);
      this.openOutputIndex = outputIndex;
      const pending = (st.pending ?? '') + delta;
      if (pending.trim().length === 0) {
        st.pending = pending;
        return;
      }
      st.pending = undefined;
      st.blockIndex = this.nextBlockIndex++;
      st.opened = true;
      out.push({
        event: 'content_block_start',
        data: { type: 'content_block_start', index: st.blockIndex, content_block: { type: 'thinking', thinking: '' } },
      });
      out.push({
        event: 'content_block_delta',
        data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'thinking_delta', thinking: pending } },
      });
      return;
    }
    if (!delta) return;
    out.push({
      event: 'content_block_delta',
      data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'thinking_delta', thinking: delta } },
    });
  }

  private onFunctionArgsDelta(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    const outputIndex = typeof e.output_index === 'number' ? e.output_index : -1;
    const st = this.blocks.get(outputIndex);
    const delta = typeof e.delta === 'string' ? e.delta : '';
    if (!st || st.kind !== 'function_call' || !st.opened) return;
    if (delta) {
      st.argsSent = (st.argsSent ?? 0) + delta.length;
      out.push({
        event: 'content_block_delta',
        data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'input_json_delta', partial_json: delta } },
      });
    }
  }

  private onItemDone(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    const outputIndex = typeof e.output_index === 'number' ? e.output_index : -1;
    const st = this.blocks.get(outputIndex);
    if (!st) return;
    const item = asRecord(e.item);
    const rawEncrypted = typeof item.encrypted_content === 'string' ? item.encrypted_content : '';
    const reasoningItemId = st.kind === 'thinking' && typeof item.id === 'string' ? item.id : '';
    const encrypted = rawEncrypted
      ? `${this.signaturePrefix}${reasoningItemId ? `#id=${reasoningItemId}#` : ''}${rawEncrypted}`
      : '';

    if (st.kind === 'thinking') {
      if (st.opened) {
        if (encrypted) {
          out.push({
            event: 'content_block_delta',
            data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'signature_delta', signature: encrypted } },
          });
        }
        out.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: st.blockIndex } });
        st.opened = false;
        if (this.openOutputIndex === outputIndex) this.openOutputIndex = null;
      } else if (encrypted) {
        this.closeOpenBlockForOtherItem(outputIndex, out);
        const blockIndex = this.nextBlockIndex++;
        st.blockIndex = blockIndex;
        out.push({
          event: 'content_block_start',
          data: { type: 'content_block_start', index: blockIndex, content_block: { type: 'redacted_thinking', data: encrypted } },
        });
        out.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: blockIndex } });
        st.opened = false;
      }
      st.pending = undefined;
      if (this.openOutputIndex === outputIndex) this.openOutputIndex = null;
    } else if (st.opened) {
      if (st.kind === 'function_call') {
        const fullArgs = typeof item.arguments === 'string' ? item.arguments : '';
        const sent = st.argsSent ?? 0;
        if (fullArgs.length > sent) {
          out.push({
            event: 'content_block_delta',
            data: { type: 'content_block_delta', index: st.blockIndex, delta: { type: 'input_json_delta', partial_json: fullArgs.slice(sent) } },
          });
          st.argsSent = fullArgs.length;
        }
      }
      out.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: st.blockIndex } });
      st.opened = false;
      if (this.openOutputIndex === outputIndex) this.openOutputIndex = null;
    }
  }

  private onCompleted(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    if (this.finished) return;
    this.ensureMessageStart(e, out);
    this.drainDeferred(out, true);
    this.closeAllOpenBlocks(out);

    const resp = asRecord(e.response);
    const usage = mapUsage(resp.usage);
    const stopReason = this.resolveStopReason(resp);
    if (this.isPrematureZeroProgressMaxTokens(stopReason, usage.output_tokens)) {
      const requestedSuffix = this.requestedMaxTokens !== undefined
        ? ` (requested max_tokens: ${this.requestedMaxTokens})`
        : '';
      this.emitFailure(
        `Upstream model stopped prematurely with max_tokens after ${usage.output_tokens} output token(s) without visible text or tool calls${requestedSuffix}. Try switching models or lowering reasoning effort.`,
        out,
      );
      return;
    }
    out.push({
      event: 'message_delta',
      data: {
        type: 'message_delta',
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: {
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          cache_read_input_tokens: usage.cache_read_input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          ...(this.serviceTier !== undefined ? { service_tier: this.serviceTier } : {}),
        },
      },
    });
    const explicitEmptyRefusal = stopReason === 'refusal' && e.type === 'response.incomplete'
      && typeof resp.id === 'string' && resp.id.trim().length > 0 && resp.error == null
      && (this.emptyRefusalOrigin === null || this.emptyRefusalOrigin === resp.id)
      && Array.isArray(resp.output) && resp.output.length === 0;
    out.push({
      event: 'message_stop',
      data: { type: 'message_stop' },
      ...(explicitEmptyRefusal ? { explicitEmptyRefusal: true as const } : {}),
    });
    this.finished = true;
  }

  private onFailed(e: Record<string, unknown>, out: AnthropicSseEvent[]): void {
    if (this.finished) return;
    const resp = asRecord(e.response);
    const err = asRecord(resp.error ?? e.error);
    const baseMessage = typeof err.message === 'string' ? err.message : 'upstream response failed';
    const code =
      typeof err.code === 'string' && err.code
        ? err.code
        : typeof err.type === 'string' && err.type
          ? err.type
          : '';
    const message = code && !baseMessage.includes(code) ? `[${code}] ${baseMessage}` : baseMessage;
    this.emitFailure(message, out);
  }

  private emitFailure(message: string, out: AnthropicSseEvent[]): void {
    this.drainDeferred(out, true);
    this.closeAllOpenBlocks(out);
    out.push({
      event: 'error',
      data: { type: 'error', error: { type: 'api_error', message } },
    });
    this.finished = true;
  }

  private closeAllOpenBlocks(out: AnthropicSseEvent[]): void {
    for (const st of this.blocks.values()) {
      if (st.opened && st.blockIndex >= 0) {
        out.push({ event: 'content_block_stop', data: { type: 'content_block_stop', index: st.blockIndex } });
        st.opened = false;
      }
    }
    this.openOutputIndex = null;
  }

  private resolveStopReason(resp: Record<string, unknown>): string {
    const status = typeof resp.status === 'string' ? resp.status : '';
    if (status === 'incomplete') {
      const details = asRecord(resp.incomplete_details);
      if (details.reason === 'max_output_tokens') return 'max_tokens';
      if (details.reason === 'content_filter') return 'refusal';
    }
    return this.defaultStopReason();
  }

  private isPrematureZeroProgressMaxTokens(stopReason: string, outputTokens: number): boolean {
    if (stopReason !== 'max_tokens' || this.hasVisibleText || this.hasToolUse) return false;
    if (outputTokens > PREMATURE_MAX_TOKENS_OUTPUT_CEILING) return false;
    if (outputTokens === 0 && this.thinkingChars > PREMATURE_MAX_TOKENS_THINKING_CHAR_CEILING) return false;
    if (this.requestedMaxTokens !== undefined && this.requestedMaxTokens < PREMATURE_MAX_TOKENS_MIN_REQUESTED) {
      return false;
    }
    return true;
  }

  private defaultStopReason(): string {
    return this.hasToolUse ? 'tool_use' : 'end_turn';
  }
}
