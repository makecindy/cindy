import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { getVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { WebMicAudioEngine } from '@/voice-input/WebMicAudioEngine';
import { getVoiceInputWorkletUrl } from '@/voice-input/workletUrl';
import type { WakeWordDetection, WakeWordTiming } from '@/../shared/wakeWordIpc';
import { readVoiceCallConfiguration } from './voiceConfiguration';
import {
  sendVoiceCallCommand,
  useVoiceCallSlot,
  useVoiceCallStatus,
  useVoiceCallSummary,
} from './voiceCallStore';

const log = createLogger('wake-word');
const READY_TIMEOUT_MS = 8000;
const CONNECT_TIMEOUT_MS = 15000;

const sessionPath = (botId: string, sessionId: string) =>
  `/bots/${encodeURIComponent(botId)}/session/${encodeURIComponent(sessionId)}`;

const voiceSettingsPath = (botId: string, sessionId: string) =>
  `${sessionPath(botId, sessionId)}?settings=1&settingsPage=voice`;

export function WakeWordRuntime() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const call = useVoiceCallSummary();
  const callRef = useRef(call);
  callRef.current = call;
  const callStatus = useVoiceCallStatus();
  const [pending, setPending] = useState<WakeWordDetection | null>(null);
  const [pendingTiming, setPendingTiming] = useState<WakeWordTiming | null>(null);
  const slot = useVoiceCallSlot(pending?.sessionId ?? null);
  const engineRef = useRef<WebMicAudioEngine | null>(null);
  const startingRef = useRef(false);
  const desiredRef = useRef(false);
  const startAttemptRef = useRef(false);

  useEffect(() => {
    let disposed = false;
    const api = window.electronAPI?.wakeWord;
    if (!api) return;
    const start = async () => {
      if (engineRef.current || startingRef.current || disposed) return;
      startingRef.current = true;
      const engine = new WebMicAudioEngine({
        workletUrl: getVoiceInputWorkletUrl(),
        deviceId: getVoiceInputSettings().microphoneDeviceId ?? undefined,
        chunkMs: 100,
        latencyMs: 20,
        keepAlive: false,
        audioProcessing: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        onInterrupted: () => {
          if (engineRef.current === engine) engineRef.current = null;
          void engine.stop().catch(() => undefined);
          api.reportCaptureError('interrupted');
        },
        onStateChange: () => undefined,
      });
      engine.onPcm16k((chunk) => api.sendAudio(chunk.pcm16k));
      try {
        await engine.start();
        if (disposed || !desiredRef.current) {
          await engine.stop();
          return;
        }
        engineRef.current = engine;
      } catch (error) {
        api.reportCaptureError(
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        startingRef.current = false;
      }
    };
    const stop = () => {
      const engine = engineRef.current;
      engineRef.current = null;
      if (engine) void engine.stop();
    };
    const unsubscribe = api.onCapture((command) => {
      desiredRef.current = command.enabled;
      if (command.enabled) void start();
      else stop();
    });
    void api.getStatus().then((status) => {
      if (!disposed && status.listening) {
        desiredRef.current = true;
        void start();
      }
    });
    return () => {
      disposed = true;
      unsubscribe();
      stop();
    };
  }, []);

  useEffect(
    () => {
      const api = window.electronAPI?.wakeWord;
      if (!api) return undefined;
      return api.onDetected((detection) => {
        if (callRef.current.open) {
          toast.warning(t('bots.wakeWord.errors.busy'));
          return;
        }
        startAttemptRef.current = false;
        navigate(sessionPath(detection.bot.id, detection.sessionId));
        setPending(detection);
      });
    },
    [navigate, t],
  );

  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      setPending(null);
      toast.warning(t('bots.wakeWord.errors.noTarget'));
    }, READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pending, t]);

  useEffect(() => {
    if (!pending || !slot || startAttemptRef.current) return;
    startAttemptRef.current = true;
    const readyAt = Date.now();
    const detection = pending;
    void (async () => {
      try {
        const configured = await readVoiceCallConfiguration(
          window.electronAPI.voiceConversation,
          detection.bot.id,
        ).then(
          (config) => Boolean(config.selection),
          () => true,
        );
        if (!configured) {
          navigate(voiceSettingsPath(detection.bot.id, detection.sessionId));
          toast.warning(t('bots.wakeWord.errors.notConfigured'));
          return;
        }
        const accepted = await sendVoiceCallCommand({
          type: 'start',
          sessionId: detection.sessionId,
          bot: detection.bot,
        }).catch(() => false);
        const timing: WakeWordTiming = {
          botId: detection.bot.id,
          sessionId: detection.sessionId,
          detectedAt: detection.detectedAt,
          readyAt,
          startAcceptedAt: Date.now(),
          startAccepted: accepted,
        };
        if (accepted) setPendingTiming(timing);
        else {
          window.electronAPI?.wakeWord?.reportTiming(timing);
          toast.warning(t('bots.voiceMode.errors.busy'));
        }
      } catch (error) {
        log.warn('wake word start failed', error instanceof Error ? error.message : String(error));
        toast.warning(t('bots.wakeWord.errors.noTarget'));
      } finally {
        setPending(null);
      }
    })();
  }, [navigate, pending, slot, t]);

  useEffect(() => {
    if (!pendingTiming) return;
    const timer = setTimeout(() => {
      window.electronAPI?.wakeWord?.reportTiming(pendingTiming);
      setPendingTiming(null);
    }, CONNECT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pendingTiming]);

  useEffect(() => {
    if (!pendingTiming || !callStatus) return;
    if (callStatus.open && callStatus.state.phase === 'listening') {
      window.electronAPI?.wakeWord?.reportTiming({ ...pendingTiming, connectedAt: Date.now() });
      setPendingTiming(null);
    }
  }, [callStatus, pendingTiming]);

  return null;
}
