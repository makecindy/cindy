import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { getVoiceInputSettings, subscribeVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { createLogger } from '@/lib/logger';
import { describeCaptureError } from './captureErrorSummary';
import { toast } from '@/lib/toast';
import { WebMicAudioEngine } from '@/voice-input/WebMicAudioEngine';
import { getVoiceInputWorkletUrl } from '@/voice-input/workletUrl';
import type { WakeWordDetection, WakeWordTiming } from '@/../shared/wakeWordIpc';
import { canReplaceFailedVoiceCall } from '@/../shared/voiceConversation';
import { readVoiceCallConfiguration } from './voiceConfiguration';
import {
  getVoiceCallStatus,
  sendVoiceCallCommand,
  useVoiceCallSlot,
  useVoiceCallStatus,
} from './voiceCallStore';

const log = createLogger('wake-word');
const READY_TIMEOUT_MS = 8000;
const CONNECT_TIMEOUT_MS = 15000;

type PendingWake = {
  detection: WakeWordDetection;
  attemptId: number;
  timeoutMs: number;
};

type PendingWakeTiming = {
  timing: WakeWordTiming;
  seenOpen: boolean;
};

const sessionPath = (botId: string, sessionId: string) =>
  `/bots/${encodeURIComponent(botId)}/session/${encodeURIComponent(sessionId)}`;

const voiceSettingsPath = (botId: string, sessionId: string) =>
  `${sessionPath(botId, sessionId)}?settings=1&settingsPage=voice`;

export function WakeWordRuntime() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const callStatus = useVoiceCallStatus();
  const [pending, setPending] = useState<PendingWake | null>(null);
  const [pendingTiming, setPendingTiming] = useState<PendingWakeTiming | null>(null);
  const slot = useVoiceCallSlot(pending?.detection.sessionId ?? null);
  const engineRef = useRef<WebMicAudioEngine | null>(null);
  const desiredRef = useRef(false);
  const attemptRef = useRef(0);
  const startedAttemptRef = useRef(0);
  const captureEpochRef = useRef(0);

  useEffect(() => {
    let disposed = false;
    let token = 0;
    let captureEpoch = 0;
    let captureCommandSeen = false;
    let starting = false;
    let startingDevice: string | undefined;
    let startingEpoch = -1;
    let pendingEngine: WebMicAudioEngine | null = null;
    let engineDevice: string | undefined;
    let runningEpoch = -1;
    let settingsDevice = getVoiceInputSettings().microphoneDeviceId ?? undefined;
    const api = window.electronAPI?.wakeWord;
    if (!api) return;
    const stop = () => {
      token += 1;
      starting = false;
      startingDevice = undefined;
      startingEpoch = -1;
      runningEpoch = -1;
      const pending = pendingEngine;
      pendingEngine = null;
      if (pending) void pending.stop().catch(() => undefined);
      const engine = engineRef.current;
      engineRef.current = null;
      engineDevice = undefined;
      if (engine) void engine.stop().catch(() => undefined);
    };
    const start = async (deviceId: string | undefined) => {
      token += 1;
      const myToken = token;
      const engineEpoch = captureEpoch;
      starting = true;
      startingDevice = deviceId;
      startingEpoch = engineEpoch;
      const previousPending = pendingEngine;
      pendingEngine = null;
      if (previousPending) void previousPending.stop().catch(() => undefined);
      const engine = new WebMicAudioEngine({
        workletUrl: getVoiceInputWorkletUrl(),
        deviceId,
        chunkMs: 100,
        latencyMs: 20,
        keepAlive: false,
        audioProcessing: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        onInterrupted: () => {
          if (myToken !== token) return;
          if (pendingEngine === engine) pendingEngine = null;
          if (engineRef.current === engine) {
            engineRef.current = null;
            engineDevice = undefined;
          }
          void engine.stop().catch(() => undefined);
          api.reportCaptureError('interrupted', engineEpoch);
        },
        onStateChange: () => undefined,
      });
      pendingEngine = engine;
      engine.onPcm16k((chunk) => {
        if (!disposed && myToken === token && desiredRef.current && captureEpoch === engineEpoch) {
          api.sendAudio(chunk.pcm16k, engineEpoch);
        }
      });
      try {
        await engine.start();
        if (disposed || !desiredRef.current || myToken !== token || pendingEngine !== engine) {
          await engine.stop().catch(() => undefined);
          return;
        }
        engineRef.current = engine;
        engineDevice = deviceId;
        runningEpoch = engineEpoch;
      } catch (error) {
        if (!disposed && myToken === token) {
          api.reportCaptureError(describeCaptureError(error), engineEpoch);
        }
      } finally {
        if (pendingEngine === engine) pendingEngine = null;
        if (myToken === token) {
          starting = false;
          startingDevice = undefined;
          startingEpoch = -1;
        }
      }
    };
    const sync = () => {
      if (disposed) return;
      if (!desiredRef.current) {
        stop();
        return;
      }
      if (engineRef.current && engineDevice === settingsDevice && runningEpoch === captureEpoch) return;
      if (starting && startingDevice === settingsDevice && startingEpoch === captureEpoch) return;
      const previous = engineRef.current;
      engineRef.current = null;
      engineDevice = undefined;
      runningEpoch = -1;
      if (previous) void previous.stop().catch(() => undefined);
      void start(settingsDevice);
    };
    const unsubscribe = api.onCapture((command) => {
      if (disposed || command.epoch < captureEpoch) return;
      captureCommandSeen = true;
      const changedEpoch = captureEpoch !== command.epoch;
      captureEpoch = command.epoch;
      captureEpochRef.current = command.epoch;
      desiredRef.current = command.enabled;
      if (!command.enabled || changedEpoch) {
        attemptRef.current += 1;
        setPending(null);
      }
      sync();
    });
    const unsubscribeSettings = subscribeVoiceInputSettings((next) => {
      const nextDevice = next.microphoneDeviceId ?? undefined;
      if (disposed || nextDevice === settingsDevice) return;
      settingsDevice = nextDevice;
      sync();
    });
    void api.getStatus().then((status) => {
      if (disposed || captureCommandSeen || !status.listening) return;
      captureEpoch = status.epoch;
      captureEpochRef.current = status.epoch;
      desiredRef.current = true;
      sync();
    });
    return () => {
      disposed = true;
      attemptRef.current += 1;
      unsubscribe();
      unsubscribeSettings();
      stop();
    };
  }, []);

  useEffect(() => {
    const api = window.electronAPI?.wakeWord;
    if (!api) return undefined;
    return api.onDetected((detection) => {
      if (captureEpochRef.current &&
          (captureEpochRef.current !== detection.epoch || !desiredRef.current)) return;
      const status = getVoiceCallStatus();
      const captureCurrent = () =>
        captureEpochRef.current === detection.epoch && desiredRef.current;
      const failed = status && canReplaceFailedVoiceCall(status);
      if (status?.open && status.state.phase !== 'sleeping' && !failed) {
        toast.warning(t('bots.wakeWord.errors.busy'));
        return;
      }
      const attemptId = ++attemptRef.current;
      navigate(sessionPath(detection.bot.id, detection.sessionId));
      if (failed) {
        void sendVoiceCallCommand({ type: 'end', sessionId: status.sessionId }).catch(() => false);
      } else if (status?.open) {
        if (status.bot.id === detection.bot.id && status.sessionId === detection.sessionId) {
          setPending(null);
          const readyAt = Date.now();
          void Promise.resolve().then(() => {
            if (attemptId !== attemptRef.current || !captureCurrent()) return null;
            return sendVoiceCallCommand({
              type: 'resume',
              sessionId: detection.sessionId,
              wakeEpoch: detection.epoch,
            });
          })
            .catch(() => false)
            .then((accepted) => {
              if (accepted === null || attemptId !== attemptRef.current) return;
              if (!accepted) return;
              setPendingTiming({
                timing: {
                  botId: detection.bot.id,
                  sessionId: detection.sessionId,
                  detectedAt: detection.detectedAt,
                  readyAt,
                  startAcceptedAt: Date.now(),
                  startAccepted: true,
                },
                seenOpen: true,
              });
            });
          return;
        }
        void sendVoiceCallCommand({
          type: 'end',
          sessionId: status.sessionId,
          wakeEpoch: detection.epoch,
        }).catch(() => false);
      }
      setPending({ detection, attemptId, timeoutMs: status ? CONNECT_TIMEOUT_MS : READY_TIMEOUT_MS });
    });
  }, [navigate, t]);

  useEffect(() => {
    const api = window.electronAPI?.wakeWord;
    if (!api) return undefined;
    return api.onTriggerError(() => {
      toast.warning(t('bots.wakeWord.errors.noTarget'));
    });
  }, [t]);

  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => {
      if (pending.attemptId !== attemptRef.current) return;
      attemptRef.current += 1;
      setPending(null);
      toast.warning(t('bots.wakeWord.errors.noTarget'));
    }, pending.timeoutMs);
    return () => clearTimeout(timer);
  }, [pending, t]);

  useEffect(() => {
    if (!pending || !slot || callStatus !== null) return;
    const { detection, attemptId } = pending;
    if (attemptId !== attemptRef.current || startedAttemptRef.current === attemptId) return;
    startedAttemptRef.current = attemptId;
    const readyAt = Date.now();
    void (async () => {
      try {
        const configured = await readVoiceCallConfiguration(
          window.electronAPI.voiceConversation,
          detection.bot.id,
        ).then(
          (config) => Boolean(config.selection),
          () => true,
        );
        if (attemptId !== attemptRef.current || getVoiceCallStatus() !== null) return;
        if (!configured) {
          navigate(voiceSettingsPath(detection.bot.id, detection.sessionId));
          toast.warning(t('bots.wakeWord.errors.notConfigured'));
          return;
        }
        const accepted = await sendVoiceCallCommand({
          type: 'start',
          sessionId: detection.sessionId,
          bot: detection.bot,
          wakeEpoch: detection.epoch,
        }).catch(() => false);
        if (attemptId !== attemptRef.current) return;
        const timing: WakeWordTiming = {
          botId: detection.bot.id,
          sessionId: detection.sessionId,
          detectedAt: detection.detectedAt,
          readyAt,
          startAcceptedAt: Date.now(),
          startAccepted: accepted,
        };
        if (accepted) setPendingTiming({ timing, seenOpen: false });
        else {
          window.electronAPI?.wakeWord?.reportTiming(timing);
          toast.warning(t('bots.voiceMode.errors.busy'));
        }
      } catch (error) {
        if (attemptId === attemptRef.current) {
          log.warn(
            'wake word start failed',
            error instanceof Error ? error.message : String(error),
          );
          toast.warning(t('bots.wakeWord.errors.noTarget'));
        }
      } finally {
        if (attemptId === attemptRef.current) setPending(null);
      }
    })();
  }, [callStatus, navigate, pending, slot, t]);

  useEffect(() => {
    if (!pendingTiming) return;
    const timer = setTimeout(() => {
      window.electronAPI?.wakeWord?.reportTiming(pendingTiming.timing);
      setPendingTiming(null);
    }, CONNECT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pendingTiming]);

  useEffect(() => {
    if (!pendingTiming) return;
    const { timing } = pendingTiming;
    const report = (connectedAt?: number) => {
      window.electronAPI?.wakeWord?.reportTiming(
        connectedAt === undefined ? timing : { ...timing, connectedAt },
      );
      setPendingTiming(null);
    };
    if (!callStatus) {
      if (pendingTiming.seenOpen) report();
      return;
    }
    const matchesAwakenedCall =
      callStatus.bot.id === timing.botId && callStatus.sessionId === timing.sessionId;
    if (!matchesAwakenedCall) {
      if (pendingTiming.seenOpen || callStatus.open) report();
      return;
    }
    if (callStatus.open) {
      if (callStatus.state.phase === 'listening') {
        report(Date.now());
        return;
      }
      if (callStatus.state.phase === 'error') {
        report();
        return;
      }
      if (!pendingTiming.seenOpen) setPendingTiming({ ...pendingTiming, seenOpen: true });
      return;
    }
    if (callStatus.state.phase === 'error' || pendingTiming.seenOpen) report();
  }, [callStatus, pendingTiming]);

  return null;
}
