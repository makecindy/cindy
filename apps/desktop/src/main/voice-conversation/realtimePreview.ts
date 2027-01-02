import { RealtimeProtocolAdapter } from './realtimeProtocol.js';
import type WebSocket from 'ws';
import type { RealtimeConnection } from './realtimeModels.js';
import {
  isRealtimeQuotaErrorPayload,
  readRealtimeHandshakeRefusal,
} from './realtimeSession.js';
import { connectRealtimeSocket } from './realtimeSocket.js';
import { SpeechError } from './speechError.js';
import { DEFAULT_OPENAI_REALTIME_SPEED, guidedRealtimeOutput, type RealtimeVoiceGuide } from '../../shared/realtimeVoice.js';

const SAMPLE_RATE = 24_000;
const MAX_BYTES = SAMPLE_RATE * 2 * 60;

export class RealtimeVoicePreview {
  private socket?: WebSocket;
  private reader?: ReadableStreamDefaultReader<ArrayBuffer>;
  private first?: ArrayBuffer;
  private guideRefreshUsed = false;

  constructor(
    private readonly binding: RealtimeConnection,
    private readonly model: string,
    private readonly assertCurrent: () => void,
    private readonly loadGuide?: (force: boolean) => Promise<RealtimeVoiceGuide | undefined>,
  ) {}

  async start(options: { voice: string; speed?: number; text: string }) {
    if (this.binding.protocol === 'openai-live') throw new SpeechError('unavailable');
    try {
      return await this.play(options);
    } catch (error) {
      if (!(error instanceof SpeechError) || error.code !== 'realtime_guide_reconnect') throw error;
      this.assertCurrent();
      return this.play(options);
    }
  }

  private async play({ voice, speed, text }: { voice: string; speed?: number; text: string }) {
    const adapter = new RealtimeProtocolAdapter(this.binding.protocol, {
      gatewayNative: this.binding.gatewayNative,
    });
    let guide = await this.loadGuide?.(false);
    this.assertCurrent();
    const socket = await connectRealtimeSocket(this.binding, this.assertCurrent);
    this.socket = socket;
    let received = 0;
    let requested = false;
    let ended = false;
    let handshakeRefused = false;
    let cancelHandshakeRead: (() => void) | undefined;
    let retriedWithoutSpeed = false;
    const requestedSpeed =
      this.binding.protocol === 'openai-realtime' ? (speed ?? DEFAULT_OPENAI_REALTIME_SPEED) : undefined;
    const stream = new ReadableStream<ArrayBuffer>({
      start: (controller) => {
        const finish = (error?: SpeechError) => {
          if (ended) return;
          ended = true;
          cancelHandshakeRead?.();
          cancelHandshakeRead = undefined;
          if (error) controller.error(error);
          else controller.close();
          socket.terminate();
        };
        const send = (event: object) => {
          this.assertCurrent();
          for (const encoded of adapter.encodeEvents(event)) socket.send(encoded);
        };
        let refreshedHere = false;
        let refreshing = false;
        let lastStartEventId: string | undefined;
        const start = (omitSpeed = false) => {
          const output = this.loadGuide ? guidedRealtimeOutput(guide, voice, speed) : { voice, speed: requestedSpeed };
          lastStartEventId = this.loadGuide ? crypto.randomUUID() : undefined;
          send({
            ...adapter.start({
              kind: 'preview',
              model: this.model,
              voice: output.voice ?? '',
              speed: omitSpeed ? undefined : output.speed,
              speedRange: guide?.speed,
            }),
            ...(lastStartEventId ? { event_id: lastStartEventId } : {}),
          });
        };
        socket.on('error', () => {
          if (!handshakeRefused) {
            finish(new SpeechError(refreshedHere && !requested ? 'realtime_guide_reconnect' : 'request'));
          }
        });
        socket.once('unexpected-response', (_request, response) => {
          handshakeRefused = true;
          if (ended) {
            if (!response.destroyed) response.destroy();
            return;
          }
          let settled = false;
          let cancel: (() => void) | undefined;
          cancel = readRealtimeHandshakeRefusal(response, (refusal) => {
            settled = true;
            if (cancel && cancelHandshakeRead === cancel) cancelHandshakeRead = undefined;
            finish(new SpeechError(refusal.quotaExceeded ? 'quota' : 'request'));
          });
          if (!settled && !ended) {
            cancelHandshakeRead = cancel;
          }
        });
        socket.on('close', (_code, reasonBuffer) => {
          if (handshakeRefused) return;
          if (refreshedHere && !requested) {
            finish(new SpeechError('realtime_guide_reconnect'));
            return;
          }
          const rawReason = Buffer.isBuffer(reasonBuffer)
            ? reasonBuffer.toString('utf8')
            : typeof reasonBuffer === 'string'
              ? reasonBuffer
              : '';
          finish(
            new SpeechError(
              isRealtimeQuotaErrorPayload(rawReason, rawReason, undefined) ? 'quota' : 'request',
            ),
          );
        });
        socket.once('open', () => {
          try { start(); } catch { finish(new SpeechError('unavailable')); }
        });
        socket.on('message', (raw) => {
          if (ended) return;
          try {
            this.assertCurrent();
            for (const event of adapter.decodeEvents(raw.toString())) {
              if (ended) break;
              if (event.type === 'session.updated' && !requested) {
                requested = true;
                const prompt = 'Read this sample aloud exactly as written: ' + text;
                if (adapter.isGeminiLive) {
                  send({ type: 'gemini.client_content', text: prompt, turnComplete: true });
                } else {
                  send({
                    type: 'conversation.item.create',
                    item: {
                      type: 'message',
                      role: 'user',
                      content: [{ type: 'input_text', text: prompt }],
                    },
                  });
                  send({ type: 'response.create' });
                }
              } else if (requested && event.type === 'response.audio.delta') {
                if (
                  typeof event.delta !== 'string' ||
                  !/^[A-Za-z0-9+/]+={0,2}$/.test(event.delta)
                )
                  throw new Error('invalid_audio');
                const pcm = Buffer.from(event.delta, 'base64');
                received += pcm.length;
                if (!pcm.length || pcm.length % 2 || received > MAX_BYTES)
                  throw new Error('invalid_audio');
                controller.enqueue(Uint8Array.from(pcm).buffer);
              } else if (event.type === 'response.done') {
                const failedError =
                  event.response?.status === 'failed'
                    ? event.response?.status_details?.error
                    : undefined;
                const quotaExceeded = failedError
                  ? isRealtimeQuotaErrorPayload(
                      failedError.message,
                      failedError.code,
                      failedError.type,
                    )
                  : false;
                finish(
                  received && event.response?.status === 'completed'
                    ? undefined
                    : new SpeechError(quotaExceeded ? 'quota' : 'request'),
                );
              } else if (event.type === 'error') {
                if (event.error?.code === 'realtime_guide_outdated') {
                  if (lastStartEventId && event.error.event_id && event.error.event_id !== lastStartEventId) continue;
                  if (refreshing) continue;
                  if (!this.loadGuide || this.guideRefreshUsed) {
                    finish(new SpeechError('realtime_guide_outdated'));
                    return;
                  }
                  this.guideRefreshUsed = refreshedHere = refreshing = true;
                  void this.loadGuide(true).then(next => {
                    refreshing = false;
                    if (!ended) {
                      guide = next;
                      start();
                    }
                  }).catch(() => finish(new SpeechError('realtime_guide_outdated')));
                  continue;
                }
                if (
                  !requested &&
                  !this.loadGuide &&
                  requestedSpeed !== undefined &&
                  !retriedWithoutSpeed &&
                  (event.error?.type === 'invalid_request_error' ||
                    String(event.error?.param ?? '').includes('speed'))
                ) {
                  retriedWithoutSpeed = true;
                  start(true);
                  return;
                }
                const quotaExceeded = isRealtimeQuotaErrorPayload(
                  event.error?.message,
                  event.error?.code,
                  event.error?.type,
                );
                finish(new SpeechError(quotaExceeded ? 'quota' : 'request'));
              }
            }
          } catch {
            finish(new SpeechError('request'));
          }
        });
      },
      cancel: () => {
        ended = true;
        cancelHandshakeRead?.();
        cancelHandshakeRead = undefined;
        socket.terminate();
      },
    });
    this.reader = stream.getReader();
    const first = await this.reader.read();
    this.assertCurrent();
    if (first.done) throw new SpeechError('cancelled');
    this.first = first.value;
    return { sampleRate: SAMPLE_RATE };
  }

  async read() {
    this.assertCurrent();
    if (this.first) {
      const pcm = this.first;
      this.first = undefined;
      return { pcm, done: false };
    }
    if (!this.reader) throw new SpeechError('cancelled');
    const { value, done } = await this.reader.read();
    this.assertCurrent();
    return { pcm: value ?? new ArrayBuffer(0), done };
  }

  cancel() {
    this.first = undefined;
    void this.reader?.cancel().catch(() => undefined);
    this.socket?.terminate();
  }
}
