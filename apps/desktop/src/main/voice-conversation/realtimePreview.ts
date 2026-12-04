import { RealtimeProtocolAdapter } from './realtimeProtocol.js';
import type WebSocket from 'ws';
import type { RealtimeConnection } from './realtimeModels.js';
import {
  isRealtimeQuotaErrorPayload,
  readRealtimeHandshakeRefusal,
} from './realtimeSession.js';
import { connectRealtimeSocket } from './realtimeSocket.js';
import { SpeechError } from './speechError.js';
import { DEFAULT_OPENAI_REALTIME_SPEED } from '../../shared/realtimeVoice.js';

const SAMPLE_RATE = 24_000;
const MAX_BYTES = SAMPLE_RATE * 2 * 60;

/** One text turn on the selected realtime model. No audio input or companion context. */
export class RealtimeVoicePreview {
  private socket?: WebSocket;
  private reader?: ReadableStreamDefaultReader<ArrayBuffer>;
  private first?: ArrayBuffer;

  constructor(
    private readonly binding: RealtimeConnection,
    private readonly model: string,
    private readonly assertCurrent: () => void,
  ) {}

  async start({ voice, speed, text }: { voice: string; speed?: number; text: string }) {
    const adapter = new RealtimeProtocolAdapter(this.binding.protocol);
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
          const encoded = adapter.encode(event);
          if (encoded !== null) socket.send(encoded);
        };
        socket.on('error', () => {
          if (!handshakeRefused) finish(new SpeechError('request'));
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
          try {
            send(
              adapter.start({
                kind: 'preview',
                model: this.model,
                voice,
                ...(requestedSpeed !== undefined ? { speed: requestedSpeed } : {}),
              }),
            );
          } catch {
            finish(new SpeechError('unavailable'));
          }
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
                if (
                  !requested &&
                  requestedSpeed !== undefined &&
                  !retriedWithoutSpeed &&
                  (event.error?.type === 'invalid_request_error' ||
                    String(event.error?.param ?? '').includes('speed'))
                ) {
                  retriedWithoutSpeed = true;
                  send(adapter.start({ kind: 'preview', model: this.model, voice }));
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
