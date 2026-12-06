import WebSocket from 'ws';
import type { RealtimeProtocol } from '../../../shared/realtimeVoice.js';
import {
  DEFAULT_REALTIME_VAD_SILENCE_MS,
  RealtimeProtocolAdapter,
  withRealtimeGatewayLocale,
} from '../realtimeProtocol.js';
import { RealtimeVoiceSession } from '../realtimeSession.js';
import { BENCHMARK_VOICE_LOCALE } from './scenarios.js';
import type {
  VoiceConductorAudioVadCaseResult,
  VoiceConductorAudioVadOptions,
  VoiceConductorAudioVadResult,
  VoiceConductorModelTarget,
  VoiceConductorProtocolCapability,
  VoiceConductorProtocolProbe,
  VoiceConductorProtocolProbeCheck,
} from './types.js';

function sanitizeProbeDetail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed.slice(0, 180) : undefined;
}

function formatWireError(event: Record<string, unknown>): string {
  const err = event.error as Record<string, unknown> | undefined;
  const parts = [err?.type, err?.code, err?.param, err?.message]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim());
  return sanitizeProbeDetail(parts.join(' · ')) ?? 'upstream_error';
}

function safeTerminateSocket(socket: WebSocket | undefined): void {
  if (!socket) return;
  if (socket.listenerCount('error') === 0) {
    socket.on('error', () => undefined);
  }
  if (socket.readyState !== WebSocket.CLOSED) {
    socket.terminate();
  }
}

async function openProbeSocket(
  target: VoiceConductorModelTarget,
  useCdpSocket: boolean,
): Promise<{ socket: WebSocket; protocol: RealtimeProtocol }> {
  const connection = target.resolveConnection();
  const protocol = (target.protocol ?? connection.protocol) as RealtimeProtocol;
  const binding = withRealtimeGatewayLocale({ ...connection, protocol }, BENCHMARK_VOICE_LOCALE);
  const socket = useCdpSocket
    ? await (await import('../realtimeSocket.js')).connectRealtimeSocket(binding, () => undefined)
    : new WebSocket(binding.url, { headers: binding.headers });

  if (socket.readyState !== WebSocket.OPEN) {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        socket.off('open', onOpen);
        socket.off('error', onError);
        socket.off('close', onClose);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      const onClose = (code: number) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`probe_socket_closed_${code}`));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        safeTerminateSocket(socket);
        reject(new Error('probe_dial_timeout'));
      }, 10_000);
      socket.once('open', onOpen);
      socket.once('error', onError);
      socket.once('close', onClose);
    });
  }
  return { socket, protocol };
}

function sendAndWaitWire(
  socket: WebSocket,
  adapter: RealtimeProtocolAdapter,
  payload: Record<string, unknown>,
  matcher: (event: Record<string, unknown>) => 'ok' | 'fail' | 'ignore',
  timeoutMs: number,
  treatTimeoutAsOk = false,
): Promise<{ ok: boolean; ms: number; detail?: string }> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean, detail?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('close', onClose);
      socket.off('error', onError);
      resolve({ ok, ms: Date.now() - t0, ...(detail ? { detail } : {}) });
    };
    const onMessage = (raw: WebSocket.RawData) => {
      try {
        const events = adapter.decodeEvents(raw.toString());
        for (const ev of events) {
          const verdict = matcher(ev);
          if (verdict === 'ok') {
            finish(true);
            return;
          }
          if (verdict === 'fail') {
            finish(false, ev.type === 'error' ? formatWireError(ev) : String(ev.type ?? 'failed'));
            return;
          }
        }
      } catch (err) {
        finish(false, err instanceof Error ? err.message : 'decode_error');
      }
    };
    const onClose = (code: number) => finish(false, `socket_closed_${code}`);
    const onError = (err: Error) => finish(false, sanitizeProbeDetail(err.message) ?? 'socket_error');
    const timer = setTimeout(() => {
      finish(treatTimeoutAsOk, treatTimeoutAsOk ? 'no_error_within_window' : `timeout_${timeoutMs}ms`);
    }, timeoutMs);

    socket.on('message', onMessage);
    socket.once('close', onClose);
    socket.once('error', onError);
    try {
      const encoded = adapter.encode(payload);
      if (encoded === null) {
        finish(false, 'unsupported_by_protocol');
        return;
      }
      socket.send(encoded);
    } catch (err) {
      finish(false, err instanceof Error ? err.message : 'send_failed');
    }
  });
}

function stripNoiseReduction(sessionUpdateEvent: Record<string, unknown>): Record<string, unknown> {
  const cloned = JSON.parse(JSON.stringify(sessionUpdateEvent)) as {
    session?: { audio?: { input?: Record<string, unknown> } };
  };
  if (cloned.session?.audio?.input && 'noise_reduction' in cloned.session.audio.input) {
    delete cloned.session.audio.input.noise_reduction;
  }
  return cloned as Record<string, unknown>;
}

function stripSpeed(sessionUpdateEvent: Record<string, unknown>): Record<string, unknown> {
  const cloned = JSON.parse(JSON.stringify(sessionUpdateEvent)) as {
    session?: { audio?: { output?: Record<string, unknown> } };
  };
  if (cloned.session?.audio?.output && 'speed' in cloned.session.audio.output) {
    delete cloned.session.audio.output.speed;
  }
  return cloned as Record<string, unknown>;
}

function hasAllRequiredCapabilities(
  checks: readonly VoiceConductorProtocolProbeCheck[],
  required: readonly VoiceConductorProtocolCapability[],
): boolean {
  return required.every((cap) => checks.some((c) => c.capability === cap && c.supported));
}

/**
 * S0 pre-flight protocol capability probe.
 * Explicitly verifies whether an upstream Realtime route supports Cindy's
 * default handshake (`noise_reduction`, `speed`), `role: "system"` passive
 * items, `conversation.item.delete`, and `opening_greeting` — capturing exact
 * wire errors rather than collapsing failures into generic disconnect codes.
 */
export async function probeRealtimeProtocolCapabilities(
  target: VoiceConductorModelTarget,
  options?: {
    useCdpSocket?: boolean;
    stepTimeoutMs?: number;
    quietAckMs?: number;
  },
): Promise<VoiceConductorProtocolProbe> {
  const stepTimeoutMs = options?.stepTimeoutMs ?? 6_000;
  const quietAckMs = options?.quietAckMs ?? 600;
  const voice = target.voice?.trim() || 'cedar';
  const checks: VoiceConductorProtocolProbeCheck[] = [];

  let socket: WebSocket | undefined;
  try {
    const opened = await openProbeSocket(target, Boolean(options?.useCdpSocket));
    socket = opened.socket;
    const protocol = opened.protocol;
    const adapter = new RealtimeProtocolAdapter(protocol);

    if (protocol === 'gemini-live') {
      const setupEvent = adapter.start({
        kind: 'call',
        model: target.modelId,
        voice,
        ...(target.thinkingLevel ? { thinkingLevel: target.thinkingLevel } : {}),
        instructions: 'Protocol compatibility probe.',
      });
      const setupRes = await sendAndWaitWire(
        socket,
        adapter,
        setupEvent,
        (ev) => (ev.type === 'session.updated' ? 'ok' : ev.type === 'error' ? 'fail' : 'ignore'),
        stepTimeoutMs,
      );
      checks.push({
        capability: 'session_update_default',
        supported: setupRes.ok,
        ms: setupRes.ms,
        ...(setupRes.detail ? { detail: setupRes.detail } : {}),
      });
      if (setupRes.ok && socket.readyState === WebSocket.OPEN) {
        const greetRes = await sendAndWaitWire(
          socket,
          adapter,
          {
            type: 'gemini.client_content',
            text: JSON.stringify({ openingGreeting: { text: '你好，我在。' } }),
            turnComplete: true,
          },
          (ev) =>
            ev.type === 'response.done'
              ? (ev.response as { status?: string } | undefined)?.status === 'completed'
                ? 'ok'
                : 'fail'
              : ev.type === 'error'
                ? 'fail'
                : 'ignore',
          stepTimeoutMs,
        );
        checks.push({
          capability: 'opening_greeting',
          supported: greetRes.ok,
          ms: greetRes.ms,
          ...(greetRes.detail ? { detail: greetRes.detail } : {}),
        });
      }
      return {
        compatibleWithDefaultClient: hasAllRequiredCapabilities(checks, [
          'session_update_default',
          'opening_greeting',
        ]),
        checks,
      };
    }

    const defaultStart = adapter.start({
      kind: 'call',
      model: target.modelId,
      voice,
      ...(protocol === 'openai-realtime' ? { speed: 1.1 } : {}),
      instructions: 'Protocol compatibility probe.',
    });

    const defaultRes = await sendAndWaitWire(
      socket,
      adapter,
      defaultStart,
      (ev) => (ev.type === 'session.updated' ? 'ok' : ev.type === 'error' ? 'fail' : 'ignore'),
      stepTimeoutMs,
    );
    checks.push({
      capability: 'session_update_default',
      supported: defaultRes.ok,
      ms: defaultRes.ms,
      ...(defaultRes.detail ? { detail: defaultRes.detail } : {}),
    });

    let sessionReady = defaultRes.ok;
    // The raw handshake is reported separately from speed support: production retries
    // the same session.update without speed when the upstream rejects it, so a proxy
    // that only rejects speed stays usable for the default client.
    let clientHandshakeSupported = defaultRes.ok;
    if (!sessionReady && socket.readyState === WebSocket.OPEN && protocol === 'openai-realtime') {
      // Mirror the production retry first so the compatibility verdict reflects what
      // the default client can actually do. Stripping noise_reduction is diagnostics
      // only; production never does it.
      const noSpeedRes = await sendAndWaitWire(
        socket,
        adapter,
        stripSpeed(defaultStart),
        (ev) => (ev.type === 'session.updated' ? 'ok' : ev.type === 'error' ? 'fail' : 'ignore'),
        stepTimeoutMs,
      );
      checks.push({
        capability: 'session_update_no_speed',
        supported: noSpeedRes.ok,
        ms: noSpeedRes.ms,
        ...(noSpeedRes.detail ? { detail: noSpeedRes.detail } : {}),
      });
      clientHandshakeSupported = noSpeedRes.ok;
      sessionReady = noSpeedRes.ok;

      if (!sessionReady && socket.readyState === WebSocket.OPEN) {
        const noNrRes = await sendAndWaitWire(
          socket,
          adapter,
          stripNoiseReduction(defaultStart),
          (ev) => (ev.type === 'session.updated' ? 'ok' : ev.type === 'error' ? 'fail' : 'ignore'),
          stepTimeoutMs,
        );
        checks.push({
          capability: 'session_update_no_noise_reduction',
          supported: noNrRes.ok,
          ms: noNrRes.ms,
          ...(noNrRes.detail ? { detail: noNrRes.detail } : {}),
        });
        sessionReady = noNrRes.ok;
      }

      if (!sessionReady && socket.readyState === WebSocket.OPEN) {
        const noBothRes = await sendAndWaitWire(
          socket,
          adapter,
          stripSpeed(stripNoiseReduction(defaultStart)),
          (ev) => (ev.type === 'session.updated' ? 'ok' : ev.type === 'error' ? 'fail' : 'ignore'),
          stepTimeoutMs,
        );
        checks.push({
          capability: 'session_update_no_noise_reduction_and_speed',
          supported: noBothRes.ok,
          ms: noBothRes.ms,
          ...(noBothRes.detail ? { detail: noBothRes.detail } : {}),
        });
        sessionReady = noBothRes.ok;
      }
    }

    if (sessionReady && socket.readyState === WebSocket.OPEN) {
      const probeItemId = 'cs_probe_system_1';
      const sysRes = await sendAndWaitWire(
        socket,
        adapter,
        {
          type: 'conversation.item.create',
          item: {
            ...(adapter.supportsItemDeletion ? { id: probeItemId } : {}),
            type: 'message',
            role: 'system',
            content: [{ type: 'input_text', text: '{"probe":true}' }],
          },
        },
        (ev) =>
          ev.type === 'conversation.item.created' || ev.type === 'conversation.item.added'
            ? 'ok'
            : ev.type === 'error'
              ? 'fail'
              : 'ignore',
        quietAckMs,
        true,
      );
      checks.push({
        capability: 'system_message_item',
        supported: sysRes.ok,
        ms: sysRes.ms,
        ...(sysRes.detail ? { detail: sysRes.detail } : {}),
      });

      if (adapter.supportsItemDeletion && socket.readyState === WebSocket.OPEN) {
        const delRes = await sendAndWaitWire(
          socket,
          adapter,
          adapter.deleteItem(probeItemId),
          (ev) =>
            ev.type === 'conversation.item.deleted'
              ? 'ok'
              : ev.type === 'error'
                ? 'fail'
                : 'ignore',
          quietAckMs,
          true,
        );
        checks.push({
          capability: 'item_delete',
          supported: delRes.ok,
          ms: delRes.ms,
          ...(delRes.detail ? { detail: delRes.detail } : {}),
        });
      }

      if (socket.readyState === WebSocket.OPEN) {
        // Send an actual openingGreeting item before response.create so the probe mirrors production.
        const greetingRole = sysRes.ok ? 'system' : 'user';
        const greetItemEncoded = adapter.encode({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: greetingRole,
            content: [
              {
                type: 'input_text',
                text: JSON.stringify({ openingGreeting: { text: '你好，我在。' } }),
              },
            ],
          },
        });
        if (greetItemEncoded) socket.send(greetItemEncoded);
        const greetRes = await sendAndWaitWire(
          socket,
          adapter,
          adapter.createResponse({ disableTools: true }),
          (ev) =>
            ev.type === 'response.done'
              ? (ev.response as { status?: string } | undefined)?.status === 'completed'
                ? 'ok'
                : 'fail'
              : ev.type === 'error'
                ? 'fail'
                : 'ignore',
          stepTimeoutMs,
        );
        checks.push({
          capability: 'opening_greeting',
          supported: greetRes.ok,
          ms: greetRes.ms,
          ...(greetRes.detail ? { detail: greetRes.detail } : {}),
        });
      }
    }

    // The handshake counts as usable when the default session.update succeeded or when
    // the production retry without speed succeeded. Every other capability stays strict.
    const requiredCaps: VoiceConductorProtocolCapability[] = adapter.supportsItemDeletion
      ? ['system_message_item', 'item_delete', 'opening_greeting']
      : ['system_message_item', 'opening_greeting'];

    return {
      compatibleWithDefaultClient:
        clientHandshakeSupported && hasAllRequiredCapabilities(checks, requiredCaps),
      checks,
    };
  } catch (err) {
    checks.push({
      capability: 'session_update_default',
      supported: false,
      ms: 0,
      detail: sanitizeProbeDetail(err instanceof Error ? err.message : String(err)) ?? 'probe_failed',
    });
    return { compatibleWithDefaultClient: false, checks };
  } finally {
    safeTerminateSocket(socket);
  }
}

/**
 * Generate a 16 kHz mono PCM16 speech-like harmonic burst (fundamental + formants)
 * suitable for driving energy-based or neural VAD deterministically.
 */
export function synthesizeSpeechBurstPcm16(durationMs: number, sampleRate = 16_000): Buffer {
  const sampleCount = Math.max(0, Math.round((durationMs / 1000) * sampleRate));
  const buf = Buffer.alloc(sampleCount * 2);
  for (let i = 0; i < sampleCount; i += 1) {
    const t = i / sampleRate;
    const envelope = Math.min(1, i / 160, (sampleCount - i) / 160);
    const sample =
      envelope *
      0.35 *
      (0.55 * Math.sin(2 * Math.PI * 190 * t) +
        0.3 * Math.sin(2 * Math.PI * 570 * t) +
        0.15 * Math.sin(2 * Math.PI * 1140 * t));
    buf.writeInt16LE(Math.max(-32767, Math.min(32767, Math.round(sample * 32767))), i * 2);
  }
  return buf;
}

/**
 * Decode a local 16 kHz mono PCM16 WAV (or raw PCM16) buffer into raw PCM16 samples.
 */
export function extractPcm16FromWavOrRaw(bytes: Buffer): Buffer {
  if (
    bytes.byteLength >= 44 &&
    bytes.toString('ascii', 0, 4) === 'RIFF' &&
    bytes.toString('ascii', 8, 12) === 'WAVE'
  ) {
    let offset = 12;
    while (offset + 8 <= bytes.byteLength) {
      const chunkId = bytes.toString('ascii', offset, offset + 4);
      const chunkSize = bytes.readUInt32LE(offset + 4);
      if (chunkId === 'data') {
        const start = offset + 8;
        const end = Math.min(bytes.byteLength, start + chunkSize);
        const slice = bytes.subarray(start, end);
        return slice.byteLength % 2 === 0 ? slice : slice.subarray(0, slice.byteLength - 1);
      }
      offset += 8 + chunkSize + (chunkSize % 2);
    }
  }
  return bytes.byteLength % 2 === 0 ? bytes : bytes.subarray(0, bytes.byteLength - 1);
}

/**
 * Run audio-input server VAD pause-resilience checks through production
 * `RealtimeVoiceSession.audio(...)`. Measures whether mid-sentence thinking
 * pauses shorter than `DEFAULT_REALTIME_VAD_SILENCE_MS` (1200ms) avoid false
 * commits while pauses longer than 1200ms commit cleanly.
 *
 * Waits for a quiet window after the last observed speech_stopped so a late
 * mid-pause split cannot masquerade as the end-of-turn stop, leak into the next
 * pause case, or turn a real false split into a pass.
 */
export async function runAudioVadProbe(
  target: VoiceConductorModelTarget,
  options?: VoiceConductorAudioVadOptions & { useCdpSocket?: boolean },
): Promise<VoiceConductorAudioVadResult> {
  const pauseCasesMs = options?.pauseCasesMs?.length
    ? [...options.pauseCasesMs]
    : [900, 1_100, 1_500];
  const fastForward = options?.fastForward === true;
  const burst = options?.speechBurstPcm16 ?? synthesizeSpeechBurstPcm16(400);
  const voice = target.voice?.trim() || 'cedar';
  const connection = target.resolveConnection();
  const protocol = (target.protocol ?? connection.protocol) as RealtimeProtocol;
  const realtimeConnection = { ...connection, protocol };

  let speechStartedCount = 0;
  let speechStoppedCount = 0;
  let disconnectedReason: string | null = null;
  let configuredSilenceMs = DEFAULT_REALTIME_VAD_SILENCE_MS;

  const session = new RealtimeVoiceSession({
    callId: 'bench-vad',
    selection: {
      mode: 'realtime',
      protocol,
      providerId: 'xd',
      modelId: target.modelId,
      voice,
    },
    connection: () => realtimeConnection,
    ...(!options?.useCdpSocket
      ? { connect: async (binding) => new WebSocket(binding.url, { headers: binding.headers }) }
      : {}),
    assertCurrent: () => undefined,
    reference: 'VAD pause resilience probe.',
    emit: (event) => {
      if (event.type === 'realtime-audio') {
        void (async () => {
          try {
            while (true) {
              const { done } = await session.read(event.itemId);
              if (done) break;
            }
          } catch {
            // Session stopped or interrupted
          }
        })();
      }
    },
    beginTurn: () => undefined,
    turn: () => true,
    handoff: async () => false,
    interrupted: () => undefined,
    onDisconnect: (info) => {
      disconnectedReason = info.reason;
      return false;
    },
    onWireEvent: (dir, ev) => {
      if (dir === 'send' && ev.type === 'session.update') {
        const s = ev.session as Record<string, unknown> | undefined;
        const td =
          ((s?.audio as Record<string, unknown> | undefined)?.input as Record<string, unknown> | undefined)
            ?.turn_detection ?? s?.turn_detection;
        const ms = (td as Record<string, unknown> | undefined)?.silence_duration_ms;
        if (typeof ms === 'number' && Number.isFinite(ms)) configuredSilenceMs = ms;
      }
      if (dir === 'receive') {
        if (ev.type === 'input_audio_buffer.speech_started') {
          speechStartedCount += 1;
        } else if (ev.type === 'input_audio_buffer.speech_stopped') {
          speechStoppedCount += 1;
        }
      }
    },
  });


  const frameBytes = 640; // 20ms @ 16 kHz mono PCM16
  const streamBuffer = async (buf: Buffer) => {
    for (let offset = 0; offset < buf.byteLength; offset += frameBytes) {
      if (disconnectedReason) break;
      const slice = buf.subarray(offset, Math.min(buf.byteLength, offset + frameBytes));
      const copy = new ArrayBuffer(slice.byteLength);
      new Uint8Array(copy).set(slice);
      session.audio(copy);
      if (!fastForward) {
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
      }
    }
  };

  const cases: VoiceConductorAudioVadCaseResult[] = [];
  const waitTimeoutMs = fastForward ? 2_000 : 5_000;
  // Sending the final PCM frame does not prove the upstream finished processing it.
  // Count stops only after the stop count has been quiet for this window, so the
  // end-of-turn stop is always the last one attributed to this case.
  const settleQuietMs = fastForward ? 80 : 700;
  const pollMs = fastForward ? 10 : 50;
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const waitForSettledStops = async (stoppedBefore: number): Promise<void> => {
    const deadline = Date.now() + waitTimeoutMs;
    let lastCount = 0;
    let lastChangeAt = Date.now();
    while (!disconnectedReason && Date.now() < deadline) {
      const count = speechStoppedCount - stoppedBefore;
      if (count !== lastCount) {
        lastCount = count;
        lastChangeAt = Date.now();
      } else if (count >= 1 && Date.now() - lastChangeAt >= settleQuietMs) {
        return;
      }
      await sleep(pollMs);
    }
  };
  try {
    await session.start();
    for (const pauseMs of pauseCasesMs) {
      const t0 = Date.now();
      const startedBefore = speechStartedCount;
      const stoppedBefore = speechStoppedCount;
      const expectedSplit = pauseMs >= configuredSilenceMs;
      const silenceBytes = Math.round((pauseMs / 1000) * 16_000) * 2;
      const endSilenceBytes = Math.round(((configuredSilenceMs + 350) / 1000) * 16_000) * 2;

      // Utterance: [speech burst 1] -> [thinking pause] -> [speech burst 2] -> [end-of-turn silence]
      // After the quiet window the full case is observable:
      // - No mid-pause split => exactly 1 speech_stopped total (0 mid-pause splits).
      // - Mid-pause split    => 2 speech_stopped total (1 mid-pause split + 1 end-of-turn stop).
      await streamBuffer(burst);
      await streamBuffer(Buffer.alloc(silenceBytes));
      await streamBuffer(burst);
      await streamBuffer(Buffer.alloc(endSilenceBytes));

      await waitForSettledStops(stoppedBefore);

      // Interrupt any auto-generated spoken reply from the end-of-turn commit.
      session.interrupt();

      const totalStops = speechStoppedCount - stoppedBefore;
      const detectedSpeech =
        protocol === 'gemini-live'
          ? totalStops > 0
          : speechStartedCount > startedBefore || totalStops > 0;
      const observedMidSplits = Math.max(0, totalStops - 1);
      const ok =
        !disconnectedReason &&
        detectedSpeech &&
        totalStops >= 1 &&
        (expectedSplit ? observedMidSplits >= 1 : observedMidSplits === 0);

      cases.push({
        label: expectedSplit
          ? `句末停顿 ${pauseMs}ms 应触发断句 (>=${configuredSilenceMs}ms)`
          : `句中停顿 ${pauseMs}ms 不应误截断 (<${configuredSilenceMs}ms)`,
        pauseMs,
        expectedSplit,
        observedSplits: observedMidSplits,
        ok,
        durationMs: Date.now() - t0,
        detail: disconnectedReason
          ? `disconnected:${disconnectedReason}`
          : !detectedSpeech
            ? 'no_speech_detected'
            : `totalStops=${totalStops}, midPauseSplits=${observedMidSplits}, threshold=${configuredSilenceMs}ms`,
      });
    }
  } finally {
    session.stop();
  }

  return {
    configuredSilenceMs,
    passed: cases.filter((c) => c.ok).length,
    total: cases.length,
    cases,
  };
}
