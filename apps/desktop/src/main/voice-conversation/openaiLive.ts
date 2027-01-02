export const OPENAI_LIVE_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const OPENAI_LIVE_TIMEOUT_MS = 30_000;
export const OPENAI_LIVE_CLOSE_TIMEOUT_MS = 4_500;

export const OPENAI_LIVE_TEXT_MAX_BYTES = 480;
export const OPENAI_LIVE_DEFAULT_VOICE = 'marin';

export function isOpenAILiveFailureReason(reason: string | undefined):
  reason is 'live_request_rejected' | 'live_frame_too_large' | 'live_endpoint_unreachable' {
  return reason === 'live_request_rejected' || reason === 'live_frame_too_large' ||
    reason === 'live_endpoint_unreachable';
}

export function openAILiveProtocolFailure(code: unknown, closeCode?: number) {
  if (code === 'request_too_large' || closeCode === 1009) return 'live_frame_too_large';
  if (code === 'unsupported_delegation' || closeCode === 1008) return 'live_request_rejected';
}

const CAPTION_PAUSE_MS = 800;
const OUTPUT_PAUSE_MS = 800;

type Event = Record<string, unknown>;
type Caption = { id: string; startMs: number; endMs: number; text: string };
type Delegation = { id: string; offsetMs: number };

export function openAILiveStart(model: string, voice: string, instructions?: string) {
  return {
    type: 'session.start',
    session: {
      model,
      ...(instructions ? { instructions } : {}),
      audio: {
        format: { type: 'audio/pcm', rate: 24_000 },
        ...(voice ? { output: { voice } } : {}),
      },
      delegation: { type: 'client' },
    },
  };
}

export function encodeOpenAILiveEvent(event: Event): string | null {
  let frame: string;
  switch (event.type) {
    case 'session.start':
    case 'session.close':
    case 'session.input_audio.mute':
    case 'session.input_audio.unmute':
    case 'session.commentary.append':
    case 'session.thinking.append':
      frame = JSON.stringify(event);
      break;
    case 'input_audio_buffer.append':
      frame = JSON.stringify({ type: 'session.input_audio.append', audio: event.audio });
      break;
    default:
      return null;
  }
  if (Buffer.byteLength(frame) > OPENAI_LIVE_MAX_FRAME_BYTES) throw new Error('audio_limit');
  return frame;
}

export class OpenAILiveBridge {
  private readonly sessionId = crypto.randomUUID();
  private sequence = 0;
  private started = false;
  private input?: Caption;
  private completedInput?: Caption;
  private pendingDelegation?: Delegation;
  private readonly delegationIds = new Set<string>();
  private delegatedInput?: string;
  private inputTimer?: ReturnType<typeof setTimeout>;
  private outputId?: string;
  private outputTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly onCaptionBoundary?: (events: Event[]) => void) {}

  consume(event: Event): Event[] {
    switch (event.type) {
      case 'session.started':
        if (this.started) return [];
        this.started = true;
        return [{ ...event, type: 'session.updated' }];
      case 'error':
        return [event];
      case 'session.output_audio.delta':
        return this.started && typeof event.delta === 'string'
          ? this.output('response.audio.delta', event.delta)
          : [];
      case 'session.output_transcript.delta':
        return this.started && typeof event.delta === 'string'
          ? this.output('response.audio_transcript.delta', event.delta)
          : [];
      case 'session.delegation.created':
        return this.started ? this.delegate(event) : [];
      case 'session.input_transcript.delta':
        return this.started ? this.inputCaption(event) : [];
      default:
        return [];
    }
  }

  dispose() {
    clearTimeout(this.outputTimer);
    clearTimeout(this.inputTimer);
  }

  private inputCaption({ delta, start_ms, end_ms }: Event): Event[] {
    if (typeof delta !== 'string' || !delta.trim() ||
      typeof start_ms !== 'number' || !Number.isFinite(start_ms) ||
      typeof end_ms !== 'number' || !Number.isFinite(end_ms)) return [];
    const previous = this.input;
    const continued = previous && start_ms - previous.endMs < CAPTION_PAUSE_MS;
    const caption = continued
      ? { ...previous, endMs: Math.max(previous.endMs, end_ms), text: previous.text + delta }
      : { id: `live-input-${this.sessionId}-${++this.sequence}`, startMs: start_ms, endMs: end_ms, text: delta };
    if (caption.text.length > 32_000) throw new Error('text_limit');
    this.input = caption;
    clearTimeout(this.inputTimer);
    this.inputTimer = setTimeout(() => {
      this.input = undefined;
      this.onCaptionBoundary?.(this.completeInput(caption));
    }, CAPTION_PAUSE_MS);
    this.inputTimer.unref();
    const events = previous && !continued ? this.completeInput(previous) : [];
    return [...events, { type: 'openai-live.input-caption', item_id: caption.id, text: caption.text, first: !continued }];
  }

  private completeInput(caption: Caption): Event[] {
    this.completedInput = caption;
    const events: Event[] = [
      { type: 'openai-live.input-caption', item_id: caption.id, text: caption.text, complete: true },
    ];
    const pending = this.pendingDelegation;
    this.pendingDelegation = undefined;
    if (pending) events.push(this.bindDelegation(pending, caption));
    return events;
  }

  private delegate(event: Event): Event[] {
    const { delegation, offset_ms } = event;
    if (!delegation || typeof delegation !== 'object' ||
      !('target' in delegation) || delegation.target !== 'client' ||
      !('id' in delegation) || typeof delegation.id !== 'string' ||
      !delegation.id || delegation.id.length > 256 ||
      typeof offset_ms !== 'number' || !Number.isFinite(offset_ms) ||
      this.delegationIds.has(delegation.id)) return [];
    if (this.delegationIds.size >= 2_000) throw new Error('call_limit');
    const request = { id: delegation.id, offsetMs: offset_ms };
    this.delegationIds.add(request.id);
    if (this.input && !this.pendingDelegation && this.input.startMs <= offset_ms) {
      this.pendingDelegation = request;
      return [];
    }
    return [this.bindDelegation(request, this.input ? undefined : this.completedInput)];
  }

  private bindDelegation(request: Delegation, caption?: Caption): Event {
    const matched = caption && caption.id !== this.delegatedInput &&
      caption.startMs <= request.offsetMs && request.offsetMs - caption.endMs <= 2_000;
    if (matched) this.delegatedInput = caption.id;
    return {
      type: 'openai-live.delegation',
      delegation_id: request.id,
      ...(matched ? { item_id: caption.id } : {}),
    };
  }

  private output(type: string, delta: string): Event[] {
    const first = !this.outputId;
    const id = this.outputId ??= `live-output-${this.sessionId}-${++this.sequence}`;
    const events: Event[] = first ? [{ type: 'response.created', response: { id } }] : [];
    events.push({ type, item_id: id, response_id: id, delta });
    clearTimeout(this.outputTimer);
    this.outputTimer = setTimeout(() => {
      this.outputId = undefined;
      this.onCaptionBoundary?.([
        { type: 'response.audio_transcript.done', item_id: id, response_id: id },
        { type: 'response.done', response: { id, status: 'completed' } },
      ]);
    }, OUTPUT_PAUSE_MS);
    this.outputTimer.unref();
    return events;
  }
}
