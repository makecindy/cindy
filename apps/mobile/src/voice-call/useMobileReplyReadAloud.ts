import { useCallback, useEffect, useRef, useState } from 'react';
import { createAudioPlayer } from 'expo-audio';
import { File, Paths } from 'expo-file-system';
import { randomUUID } from 'expo-crypto';
import { DL_VOICE_CALL_CHANNEL, REMOTE_REPLY_SEGMENT_TIMEOUT_MS, REMOTE_VOICE_CALL_PING_INTERVAL_MS, type RemoteVoiceCallProbeResult } from '@cindy/device-link';
import { subscribeRemoteVoiceCallEvent, subscribeRemoteVoiceCallHostDisconnected, useDeviceLink } from '@/device-link/DeviceLinkContext';
import { decodeBase64ToArrayBuffer } from '@/session/mobileRealtimeAudio';
import { buildWav } from '@/session/mobileVoiceCue';

export function useMobileReplyReadAloud(options: {
  deviceId: string; sessionId: string; botId?: string; enabled: boolean; owner: number;
  stopForRecording?: { current: (() => Promise<void>) | null };
  recordingBusy?(): boolean;
  invoke: ReturnType<typeof useDeviceLink>['invoke']; failed(): void;
}) {
  const { deviceId, sessionId, botId, enabled, owner, invoke } = options;
  const recordingBusy = useRef(options.recordingBusy);
  recordingBusy.current = options.recordingBusy;
  const failed = useRef(options.failed);
  failed.current = options.failed;
  const [messageId, setMessageId] = useState<string | null>(null);
  const active = useRef<{ id: string; stop(): Promise<void> } | null>(null);
  const stopRef = options.stopForRecording;
  useEffect(() => {
    if (!stopRef) return;
    stopRef.current = async () => { await active.current?.stop(); };
    return () => { stopRef.current = null; };
  }, [stopRef]);
  const [available, setAvailable] = useState('');
  const scope = JSON.stringify([owner, deviceId, sessionId, botId]);
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    void invoke<RemoteVoiceCallProbeResult>(deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'probe', sessionId, botId }])
      .then(result => { if (live && result?.readAloud) setAvailable(scope); }).catch(() => {});
    const unsubscribe = subscribeRemoteVoiceCallHostDisconnected(peer => {
      if (peer === deviceId) {
        setAvailable('');
        void active.current?.stop();
      }
    });
    return () => {
      live = false;
      unsubscribe();
      setAvailable('');
      void active.current?.stop();
    };
  }, [enabled, scope, deviceId, sessionId, botId, invoke]);

  const toggle = useCallback(async (id: string) => {
    if (!enabled || available !== scope || recordingBusy.current?.()) return;
    const previous = active.current;
    const stopped = previous?.stop();
    if (previous?.id === id) return;
    const callId = randomUUID();
    const request = <T>(op: string, fields: Record<string, unknown> = {}) =>
      invoke<T>(deviceId, DL_VOICE_CALL_CHANNEL, [{ op, callId, ...fields }]);
    let cancelPlayer: (() => void) | undefined;
    let keepalive: ReturnType<typeof setTimeout> | undefined;
    let opened = false;
    const end = () => request('end').then(() => {}, () => {});
    const run = { id, async stop() {
      if (active.current !== run) return;
      active.current = null;
      clearTimeout(keepalive);
      cancelPlayer?.();
      setMessageId(null);
      if (opened) await end();
    } };
    const renewLease = async () => {
      if (active.current !== run) return;
      try {
        await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'ping', callId }], { noResultCache: true });
        if (active.current === run) keepalive = setTimeout(renewLease, REMOTE_VOICE_CALL_PING_INTERVAL_MS);
      } catch {
        if (active.current === run) {
          failed.current();
          await run.stop();
        }
      }
    };
    active.current = run;
    setMessageId(id);
    try {
      await stopped;
      if (active.current !== run) return;
      opened = true;
      const { count } = await request<{ count: number }>('open-reply', { sessionId, botId, messageId: id });
      if (active.current !== run) { await end(); return; }
      if (!Number.isSafeInteger(count) || count < 1) throw new Error('invalid_audio');
      keepalive = setTimeout(renewLease, REMOTE_VOICE_CALL_PING_INTERVAL_MS);
      for (let index = 0; index < count && active.current === run; index++) {
        const samples = await new Promise<{ data: Int16Array; rate: number }>((resolve, reject) => {
          let seq = 0;
          let length = 0;
          const chunks: Uint8Array[] = [];
          const timer = setTimeout(() => reject(new Error('audio_timeout')), REMOTE_REPLY_SEGMENT_TIMEOUT_MS);
          const unsubscribe = subscribeRemoteVoiceCallEvent((peer, payload) => {
            if (active.current !== run || peer !== deviceId || payload.callId !== callId) return;
            const frame = payload.event;
            if (frame.type === 'ended' || frame.type === 'error') return reject(new Error('call_ended'));
            if (frame.type !== 'realtime-audio-chunk' || frame.itemId !== String(index)) return;
            if (frame.seq !== seq++) return reject(new Error('audio_interrupted'));
            const chunk = new Uint8Array(decodeBase64ToArrayBuffer(frame.pcmBase64));
            length += chunk.length;
            if (length > 8 * 1024 * 1024) return reject(new Error('invalid_audio'));
            chunks.push(chunk);
            if (frame.done) {
              if (!length) return reject(new Error('empty_audio'));
              if (length % 2) return reject(new Error('invalid_audio'));
              const data = new Uint8Array(length);
              let offset = 0;
              for (const part of chunks) { data.set(part, offset); offset += part.length; }
              resolve({ data: new Int16Array(data.buffer), rate: frame.sampleRate });
            }
          });
          cancelPlayer = () => {
            clearTimeout(timer);
            unsubscribe();
            reject(new Error('cancelled'));
          };
          void request('read-segment', { index }).catch(reject);
        }).finally(() => { cancelPlayer?.(); cancelPlayer = undefined; });
        if (active.current !== run) return;
        const file = new File(Paths.cache, 'cindy-read-' + callId + '.wav');
        try {
          await file.write(buildWav(samples.data, samples.rate));
          if (active.current !== run) return;
          const player = createAudioPlayer(file.uri);
          try {
            await new Promise<void>((resolve, reject) => {
              const sub = player.addListener('playbackStatusUpdate', status => {
                if (status.didJustFinish) resolve();
              });
              const timer = setTimeout(() => reject(new Error('playback_timeout')), 15000 + samples.data.length * 1000 / samples.rate);
              cancelPlayer = () => { clearTimeout(timer); sub.remove(); resolve(); };
              player.play();
            });
          } finally {
            cancelPlayer?.();
            cancelPlayer = undefined;
            player.release();
          }
        } finally {
          if (file.exists) await file.delete();
        }
      }
    } catch {
      if (active.current === run) failed.current();
    } finally {
      await run.stop();
    }
  }, [available, scope, enabled, invoke, deviceId, botId, sessionId]);
  return enabled && available === scope ? { messageId, toggle } : null;
}
