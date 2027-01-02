import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { useTranslation } from 'react-i18next';
import { randomUUID } from 'expo-crypto';
import {
  DL_VOICE_CALL_CHANNEL,
  REMOTE_VOICE_PREVIEW_TIMEOUT_MS,
} from '@cindy/device-link';
import { subscribeRemoteVoiceCallHostDisconnected } from '@/device-link/DeviceLinkContext';
import { useDeviceLinkActions } from '@/device-link/useDeviceLinkActions';
import type { VoicePreviewSelection } from './mobileVoiceSettingsModel';
import { playRemoteVoiceClip, receiveRemoteVoiceClip } from './remoteVoiceAudio';

export type VoicePreviewFailure = 'busy' | 'quota' | 'failed';

export interface VoicePreviewState {
  id: string;
  phase: 'preparing' | 'playing' | 'failed';
  failure?: VoicePreviewFailure;
}

export function voicePreviewFailure(cause: unknown): VoicePreviewFailure {
  const message = cause instanceof Error ? cause.message : String(cause ?? '');
  if (/VOICE_CONVERSATION_BUSY/.test(message)) return 'busy';
  return /quota/i.test(message) ? 'quota' : 'failed';
}

export function useVoicePreview(deviceId: string | undefined) {
  const { t } = useTranslation();
  const { invoke, openLink } = useDeviceLinkActions();
  const transport = useRef({ invoke, openLink });
  transport.current = { invoke, openLink };
  const [state, setState] = useState<VoicePreviewState | null>(null);
  const active = useRef<{ stop(): void } | null>(null);
  const text = t('settings.voice.previewText');

  const stop = useCallback(() => {
    active.current?.stop();
    setState(null);
  }, []);

  const start = useCallback(async (id: string, selection: VoicePreviewSelection) => {
    if (!deviceId) return;
    active.current?.stop();
    const callId = randomUUID();
    const queued = new AbortController();
    const request = (op: 'preview-voice' | 'end', fields: object = {}) =>
      transport.current.invoke(
        deviceId,
        DL_VOICE_CALL_CHANNEL,
        [{ op, callId, ...fields }],
        op === 'preview-voice' ? { cancelWhileQueued: queued.signal } : undefined,
      );
    let cancel = () => {};
    let requested = false;
    let received = false;
    const run = {
      stop() {
        if (active.current !== run) return;
        active.current = null;
        queued.abort(new Error('cancelled'));
        cancel();
        if (requested && !received) void request('end').catch(() => undefined);
      },
    };
    active.current = run;
    setState({ id, phase: 'preparing' });
    try {
      await transport.current.openLink(deviceId);
      if (active.current !== run) return;
      requested = true;
      const receiving = receiveRemoteVoiceClip({
        callId, deviceId, itemId: callId, timeoutMs: REMOTE_VOICE_PREVIEW_TIMEOUT_MS,
        request: () => request('preview-voice', { selection, text }),
      });
      cancel = receiving.cancel;
      const clip = await receiving.promise;
      received = true;
      if (active.current !== run) return;
      setState({ id, phase: 'playing' });
      const playing = playRemoteVoiceClip(clip, `preview-${callId}`, {
        playsWhenMuted: Platform.OS === 'ios',
      });
      cancel = playing.cancel;
      await playing.promise;
      if (active.current !== run) return;
      active.current = null;
      setState(null);
    } catch (cause) {
      if (active.current !== run) return;
      run.stop();
      setState({ id, phase: 'failed', failure: voicePreviewFailure(cause) });
    }
  }, [deviceId, text]);

  const currentDevice = useRef(deviceId);
  useEffect(() => {
    if (currentDevice.current !== deviceId) {
      currentDevice.current = deviceId;
      setState(null);
    }
    const unsubscribe = subscribeRemoteVoiceCallHostDisconnected((peer) => {
      if (peer === deviceId) stop();
    });
    const background = AppState.addEventListener('change', (next) => {
      if (next === 'background') stop();
    });
    return () => {
      unsubscribe();
      background.remove();
      active.current?.stop();
    };
  }, [deviceId, stop]);

  return { start, state, stop };
}
