import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

import { getVoiceInputSettings, subscribeVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { WebMicAudioEngine } from '@/voice-input/WebMicAudioEngine';
import { getVoiceInputWorkletUrl } from '@/voice-input/workletUrl';
import type { WakeWordDetection, WakeWordTiming } from '@/../shared/wakeWordIpc';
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
  const callStatusRef = useRef(callStatus);
  callStatusRef.current = callStatus;
  const [pending, setPending] = useState<WakeWordDetection | null>(null);
  const [pendingTiming, setPendingTiming] = useState<PendingWakeTiming | null>(null);
  const slot = useVoiceCallSlot(pending?.sessionId ?? null);
  const engineRef = useRef<WebMicAudioEngine | null>(null);
  const desiredRef = useRef(false);
  const startAttemptRef = useRef(false);
  const attemptRef = useRef(0);
  const awaitingCloseRef = useRef(false);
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
        if (desiredRef.current) api.sendAudio(chunk.pcm16k, engineEpoch);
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
          api.reportCaptureError(
            error instanceof Error ? error.message : String(error),
            engineEpoch,
          );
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
      captureCommandSeen = true;
      captureEpoch = command.epoch;
      captureEpochRef.current = command.epoch;
      desiredRef.current = command.enabled;
      if (!command.enabled) {
        attemptRef.current += 1;
        startAttemptRef.current = false;
        awaitingCloseRef.current = false;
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
      startAttemptRef.current = false;
      unsubscribe();
      unsubscribeSettings();
      stop();
    };
  }, []);

  useEffect(() => {
    const api = window.electronAPI?.wakeWord;
    if (!api) return undefined;
    return api.onDetected((detection) => {
      const status = callStatusRef.current;
      const captureCurrent = () =>
        captureEpochRef.current === detection.epoch && desiredRef.current;
      if (status?.open && status.state.phase !== 'sleeping') {
        toast.warning(t('bots.wakeWord.errors.busy'));
        return;
      }
      attemptRef.current += 1;
      startAttemptRef.current = false;
      awaitingCloseRef.current = false;
      navigate(sessionPath(detection.bot.id, detection.sessionId));
      if (status?.open && status.state.phase === 'sleeping') {
        if (status.bot.id === detection.bot.id && status.sessionId === detection.sessionId) {
          const attemptId = attemptRef.current;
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
              if (accepted) {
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
                return;
              }
              awaitingCloseRef.current = true;
              void sendVoiceCallCommand({ type: 'end', sessionId: status.sessionId }).catch(
                () => false,
              );
              setPending(detection);
            });
          return;
        }
        awaitingCloseRef.current = true;
        void sendVoiceCallCommand({ type: 'end', sessionId: status.sessionId }).catch(() => false);
        setPending(detection);
        return;
      }
      setPending(detection);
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
      attemptRef.current += 1;
      startAttemptRef.current = false;
      setPending(null);
      toast.warning(t('bots.wakeWord.errors.noTarget'));
    }, READY_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [pending, t]);

  useEffect(() => {
    if (!pending || !slot || startAttemptRef.current) return;
    if (callStatus?.open) return;
    startAttemptRef.current = true;
    const attemptId = attemptRef.current;
    const readyAt = Date.now();
    const detection = pending;
    const switching = awaitingCloseRef.current;
    awaitingCloseRef.current = false;
    void (async () => {
      try {
        const configured = await readVoiceCallConfiguration(
          window.electronAPI.voiceConversation,
          detection.bot.id,
        ).then(
          (config) => Boolean(config.selection),
          () => true,
        );
        if (attemptId !== attemptRef.current) return;
        if (!configured) {
          navigate(voiceSettingsPath(detection.bot.id, detection.sessionId));
          toast.warning(t('bots.wakeWord.errors.notConfigured'));
          return;
        }
        let accepted = false;
        const attempts = switching ? 30 : 1;
        for (let attempt = 0; attempt < attempts; attempt += 1) {
          if (attemptId !== attemptRef.current) return;
          if (getVoiceCallStatus()?.open) break;
          accepted = await sendVoiceCallCommand({
            type: 'start',
            sessionId: detection.sessionId,
            bot: detection.bot,
          }).catch(() => false);
          if (accepted || !switching) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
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
