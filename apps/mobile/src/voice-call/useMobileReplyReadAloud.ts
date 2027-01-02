import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { randomUUID } from 'expo-crypto';
import { DL_VOICE_CALL_CHANNEL, REMOTE_REPLY_SEGMENT_TIMEOUT_MS, REMOTE_VOICE_CALL_PING_INTERVAL_MS, type RemoteVoiceCallProbeResult } from '@cindy/device-link';
import { subscribeRemoteVoiceCallHostDisconnected, useDeviceLink } from '@/device-link/DeviceLinkContext';
import { playRemoteVoiceClip, receiveRemoteVoiceClip } from './remoteVoiceAudio';

export function useMobileReplyReadAloud(options: {
  deviceId: string; sessionId: string; botId?: string; enabled: boolean; owner: number;
  stopForRecording?: { current: (() => void) | null };
  recordingBusy?(): boolean;
  invoke: ReturnType<typeof useDeviceLink>['invoke']; failed(): void;
}) {
  const { deviceId, sessionId, botId, enabled, owner, invoke } = options;
  const recordingBusy = useRef(options.recordingBusy);
  recordingBusy.current = options.recordingBusy;
  const failed = useRef(options.failed);
  failed.current = options.failed;
  type Playback = { id: string; stop(): Promise<void> };
  const [playback, setPlayback] = useState<Playback | null>(null);
  const active = useRef<Playback | null>(null);
  const stopRef = options.stopForRecording;
  useEffect(() => {
    if (!stopRef) return;
    stopRef.current = () => { void active.current?.stop(); };
    return () => { stopRef.current = null; };
  }, [stopRef]);
  const [available, setAvailable] = useState<{ scope: string } | null>(null);
  const capability = useRef(available);
  const scope = JSON.stringify([owner, deviceId, sessionId, botId]);
  useLayoutEffect(() => {
    if (!enabled) return;
    const token = { scope };
    capability.current = token;
    void invoke<RemoteVoiceCallProbeResult>(deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'probe', sessionId, botId }])
      .then(result => { if (capability.current === token && result?.readAloud) setAvailable(token); }).catch(() => {});
    const unsubscribe = subscribeRemoteVoiceCallHostDisconnected(peer => {
      if (peer === deviceId) {
        capability.current = null;
        setAvailable(null);
        void active.current?.stop();
      }
    });
    return () => {
      capability.current = null;
      unsubscribe();
      setAvailable(null);
      void active.current?.stop();
    };
  }, [enabled, scope, deviceId, sessionId, botId, invoke]);

  const start = useCallback(async (id: string) => {
    if (!enabled || !available || capability.current !== available || recordingBusy.current?.()) return;
    const previous = active.current;
    if (previous?.id === id) return;
    const stopped = previous?.stop();
    const callId = randomUUID();
    const request = <T>(op: string, fields: Record<string, unknown> = {}) =>
      invoke<T>(deviceId, DL_VOICE_CALL_CHANNEL, [{ op, callId, ...fields }]);
    let cancelReceive: (() => void) | undefined;
    let cancelPlayer: (() => void) | undefined;
    let keepalive: ReturnType<typeof setTimeout> | undefined;
    let opened = false;
    const end = () => request('end').then(() => {}, () => {});
    const run = { id, async stop() {
      if (active.current !== run) return;
      active.current = null;
      clearTimeout(keepalive);
      cancelReceive?.();
      cancelPlayer?.();
      setPlayback(null);
      if (opened) await end();
    } };
    let prefetchFailed = false;
    const needsLease = () => active.current === run && !prefetchFailed;
    const renewLease = async () => {
      if (!needsLease()) return;
      try {
        await invoke(deviceId, DL_VOICE_CALL_CHANNEL, [{ op: 'ping', callId }], { noResultCache: true });
        if (needsLease()) keepalive = setTimeout(renewLease, REMOTE_VOICE_CALL_PING_INTERVAL_MS);
      } catch {
        if (needsLease()) {
          failed.current();
          await run.stop();
        }
      }
    };
    active.current = run;
    setPlayback(run);
    try {
      await stopped;
      if (active.current !== run) return;
      opened = true;
      const { count } = await request<{ count: number }>('open-reply', { sessionId, botId, messageId: id });
      if (active.current !== run) { await end(); return; }
      if (!Number.isSafeInteger(count) || count < 1) throw new Error('invalid_audio');
      keepalive = setTimeout(renewLease, REMOTE_VOICE_CALL_PING_INTERVAL_MS);
      const receive = async (index: number) => {
        let transferred: Promise<unknown> | undefined;
        const receiving = receiveRemoteVoiceClip({
          callId, deviceId, itemId: String(index), timeoutMs: REMOTE_REPLY_SEGMENT_TIMEOUT_MS,
          request: () => {
            transferred = request('read-segment', { index });
            return transferred;
          },
        });
        cancelReceive = receiving.cancel;
        const clip = await receiving.promise;
        cancelReceive = undefined;
        return { clip, transferred };
      };
      let segment = await receive(0);
      for (let index = 0; index < count && active.current === run; index++) {
        const { clip, transferred } = segment;
        let next: Promise<typeof segment | null> | undefined;
        const playing = playRemoteVoiceClip(clip, `read-${callId}`, {
          onStarted() {
            if (index + 1 >= count) return;
            next = Promise.resolve(transferred)
              .then(() => active.current === run ? receive(index + 1) : null)
              .catch(() => {
                prefetchFailed = true;
                clearTimeout(keepalive);
                return null;
              });
          },
        });
        cancelPlayer = playing.cancel;
        await playing.promise;
        cancelPlayer = undefined;
        if (active.current !== run || index + 1 >= count) return;
        const ready = await next;
        if (!ready) throw new Error('audio_interrupted');
        segment = ready;
      }
    } catch {
      if (active.current === run) failed.current();
    } finally {
      await run.stop();
    }
  }, [available, enabled, invoke, deviceId, botId, sessionId]);
  return enabled && available?.scope === scope ? { messageId: playback?.id ?? null, start, stop: () => playback?.stop() } : null;
}
