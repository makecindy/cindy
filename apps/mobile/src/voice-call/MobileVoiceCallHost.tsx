import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { native as carPlayNative } from '@/carplay/native';
import {
  subscribeRemoteVoiceCallEvent,
  subscribeRemoteVoiceCallHostDisconnected,
  useDeviceLink,
} from '@/device-link/DeviceLinkContext';
import {
  isMobileVoiceCallAudioSupported,
  startMobileVoiceCallAudio,
} from '@/session/mobileRealtimeAudio';
import {
  isWatchVoiceAudioBridgeReady,
  startWatchVoiceCallAudio,
} from '@/watch-voice/watchAudioHandle';
import { createMobileSpeakerGate } from '@/session/mobileSpeakerFilter';
import {
  resolveMobileVoiceRecordingPermission,
  waitForMobileVoiceAppActive,
} from '@/session/mobileVoiceStartup';
import { spacing } from '@/theme';
import {
  MobileVoiceCallController,
  type MobileVoiceCallSnapshot,
} from './MobileVoiceCallController';
import { MobileVoiceCallBar } from './MobileVoiceCallBar';
import { MobileVoiceCallTranscriptSheet } from './MobileVoiceCallTranscriptSheet';
import { MobileVoiceSettingsSheet } from './MobileVoiceSettingsSheet';
import {
  mobileVoiceCallStore,
  useMobileVoiceCallState,
  type ActiveMobileVoiceCallTarget,
} from './mobileVoiceCallStore';

async function requestMobileVoiceCallMicPermission(
  isCurrent: () => boolean,
): Promise<'granted' | 'denied' | 'cancelled'> {
  const { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } = await import(
    'expo-audio'
  );
  const abort = new AbortController();
  const isAppActive = () => AppState.currentState === 'active';
  const subscribeToAppState = (listener: (state: string) => void) => {
    const sub = AppState.addEventListener('change', (next) => listener(next));
    return () => sub.remove();
  };
  return resolveMobileVoiceRecordingPermission({
    getPermission: getRecordingPermissionsAsync,
    requestPermission: requestRecordingPermissionsAsync,
    isRequestCurrent: isCurrent,
    isAppActive,
    subscribeToAppState,
    signal: abort.signal,
    waitForAppActive: () =>
      waitForMobileVoiceAppActive({
        isAppActive,
        subscribe: subscribeToAppState,
        signal: abort.signal,
      }),
  });
}

/**
 * Root-level host for companion realtime voice calls.
 *
 * Lives above the navigation stack so an ongoing voice call survives screen
 * switches while showing a compact floating pill outside its owning session,
 * and tears down cleanly on sign-out, account switch, or app backgrounding.
 */
export function MobileVoiceCallHost() {
  const auth = useAuth();
  const deviceLink = useDeviceLink();
  const router = useRouter();
  const { i18n } = useTranslation();
  const insets = useSafeAreaInsets();
  const callState = useMobileVoiceCallState();
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');
  const [settingsMounted, setSettingsMounted] = useState(false);

  const controllerRef = useRef<MobileVoiceCallController | null>(null);
  const carPlayRetentionControllerRef = useRef<MobileVoiceCallController | null>(null);
  const unsubSnapshotRef = useRef<(() => void) | null>(null);
  const activeTargetRef = useRef<ActiveMobileVoiceCallTarget | null>(null);
  const backgroundHoldRef = useRef<(() => void) | null>(null);
  const pendingEndRef = useRef<Promise<void> | null>(null);
  const invokeRef = useRef(deviceLink.invoke);
  invokeRef.current = deviceLink.invoke;
  const holdBackgroundRef = useRef(deviceLink.holdBackgroundConnection);
  holdBackgroundRef.current = deviceLink.holdBackgroundConnection;
  const localeRef = useRef(i18n.language);
  localeRef.current = i18n.language;

  const takeBackgroundHold = useCallback(() => {
    const release = backgroundHoldRef.current;
    backgroundHoldRef.current = null;
    return release;
  }, []);

  const trackEnd = useCallback((promise: Promise<void>) => {
    const prev = pendingEndRef.current;
    const chained: Promise<void> = (prev ? prev.then(() => promise) : promise)
      .catch(() => undefined)
      .finally(() => {
        if (pendingEndRef.current === chained) {
          pendingEndRef.current = null;
        }
      });
    pendingEndRef.current = chained;
    return chained;
  }, []);

  const disposeController = useCallback((endRemote: boolean) => {
    const prev = controllerRef.current;
    controllerRef.current = null;
    carPlayRetentionControllerRef.current = null;
    unsubSnapshotRef.current?.();
    unsubSnapshotRef.current = null;
    activeTargetRef.current = null;
    const releaseHold = takeBackgroundHold();
    if (prev && endRemote) {
      void trackEnd(prev.end()).finally(() => releaseHold?.());
    } else {
      releaseHold?.();
    }
  }, [takeBackgroundHold, trackEnd]);

  const syncSnapshot = useCallback(
    (target: ActiveMobileVoiceCallTarget, snapshot: MobileVoiceCallSnapshot) => {
      if (snapshot.phase === 'idle') {
        activeTargetRef.current = null;
        takeBackgroundHold()?.();
        mobileVoiceCallStore.setTargetAndSnapshot(null, snapshot);
        return;
      }
      activeTargetRef.current = target;
      if (snapshot.phase === 'error' || snapshot.phase === 'paused') {
        takeBackgroundHold()?.();
      }
      mobileVoiceCallStore.setTargetAndSnapshot(target, snapshot);
    },
    [takeBackgroundHold],
  );

  const startCall = useCallback(
    (target: ActiveMobileVoiceCallTarget) => {
      disposeController(true);
      activeTargetRef.current = target;
      const isCarPlay = target.origin === 'carplay';
      const isWatch = target.origin === 'watch';
      const isWatchAudio = isWatch && (target.watchAudioMode ?? 'watch_audio') === 'watch_audio';
      const keepAliveAtStart =
        isCarPlay || isWatch || mobileVoiceCallStore.getState().carPlayConnected;
      if (keepAliveAtStart) {
        backgroundHoldRef.current = holdBackgroundRef.current?.() ?? null;
      }
      const controller: MobileVoiceCallController = new MobileVoiceCallController({
        deviceId: target.deviceId,
        botId: target.botId,
        sessionId: target.sessionId,
        locale: localeRef.current,
        isAudioSupported: isWatchAudio
          ? isWatchVoiceAudioBridgeReady
          : isMobileVoiceCallAudioSupported,
        requestMicPermission: (): Promise<'granted' | 'denied' | 'cancelled'> =>
          isWatchAudio
            ? Promise.resolve('granted')
            : isCarPlay
              ? (carPlayNative
                  ? carPlayNative.microphoneGranted().then(
                      (granted) => (granted ? 'granted' : 'denied'),
                      () => 'denied',
                    )
                  : Promise.resolve('denied'))
              : requestMobileVoiceCallMicPermission(
                  () => controllerRef.current === controller,
                ),
        invoke: (deviceId, channel, args, opts) => {
          const op = (args?.[0] as { op?: unknown } | undefined)?.op;
          const keepAlive =
            isCarPlay || isWatch || mobileVoiceCallStore.getState().carPlayConnected;
          const preSend =
            keepAlive && op !== 'end'
              ? () => {
                  if (controllerRef.current !== controller) {
                    throw new Error('call_ended');
                  }
                }
              : opts?.preSend;
          return invokeRef.current(deviceId, channel, args, {
            ...opts,
            ...(keepAlive ? { background: true } : {}),
            ...(preSend ? { preSend } : {}),
          });
        },
        subscribePush: subscribeRemoteVoiceCallEvent,
        startAudio: (audioOpts) => {
          if (isWatchAudio) {
            return startWatchVoiceCallAudio(audioOpts);
          }
          const allowBackground =
            isCarPlay || isWatch || mobileVoiceCallStore.getState().carPlayConnected;
          return startMobileVoiceCallAudio({
            ...audioOpts,
            ...(allowBackground ? { allowBackground: true } : {}),
          });
        },
        createSpeakerGate: (onFiltered) => createMobileSpeakerGate(onFiltered),
        shouldEmitLevel: () => isWatchAudio || AppState.currentState === 'active',
        isQuestionPending: () =>
          mobileVoiceCallStore.isQuestionPending(target.deviceId, target.sessionId),
        getQuestionTarget: () =>
          mobileVoiceCallStore.getQuestionTarget(target.deviceId, target.sessionId),
      });
      const waitPreviousEnd = pendingEndRef.current;
      controllerRef.current = controller;
      if (!isCarPlay && !isWatch && keepAliveAtStart) {
        carPlayRetentionControllerRef.current = controller;
      }
      unsubSnapshotRef.current = controller.subscribe(() => {
        if (controllerRef.current !== controller) return;
        syncSnapshot(target, controller.getSnapshot());
      });
      if (!waitPreviousEnd) {
        void controller.start();
        return;
      }
      // Wait briefly for any prior call's remote `end` & native audio `stop` to settle
      // (e.g. mid-call CarPlay buddy switch on the same host computer) so Desktop Main
      // does not reject the new call with `busy`, bounded so an unreachable old host never stalls.
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      void Promise.race([
        waitPreviousEnd,
        new Promise<void>((resolve) => {
          timeoutId = setTimeout(resolve, 2_000);
        }),
      ])
        .finally(() => {
          if (timeoutId !== undefined) clearTimeout(timeoutId);
        })
        .then(() => {
          if (controllerRef.current !== controller) return;
          void controller.start();
        });
    },
    [disposeController, syncSnapshot],
  );

  useEffect(() => {
    mobileVoiceCallStore.bindHost({
      start: startCall,
      toggleMute: () => {
        void controllerRef.current?.toggleMute();
      },
      interrupt: () => {
        void controllerRef.current?.interrupt();
      },
      end: () => {
        const controller = controllerRef.current;
        const releaseHold = takeBackgroundHold();
        disposeController(false);
        if (controller) {
          void trackEnd(controller.end()).finally(() => releaseHold?.());
        } else {
          releaseHold?.();
        }
        mobileVoiceCallStore.setTargetAndSnapshot(null, {
          phase: 'idle',
          callId: null,
          muted: false,
          level: 0,
          transcript: '',
          callRecord: null,
          modelName: '',
          voice: '',
          reconnecting: null,
          speakerFiltered: false,
          exitCountdown: null,
          error: null,
        });
      },
      cancelExitCountdown: () => {
        controllerRef.current?.cancelExitCountdown();
      },
      retry: () => {
        const currentTarget = activeTargetRef.current ?? mobileVoiceCallStore.getState().target;
        if (currentTarget) startCall(currentTarget);
      },
      refreshQuestion: () => {
        controllerRef.current?.refreshQuestion();
      },
    });
    return () => {
      mobileVoiceCallStore.bindHost(null);
      disposeController(true);
    };
  }, [disposeController, startCall, takeBackgroundHold, trackEnd]);

  // Tear down immediately on sign-out or account switch.
  const accountKey =
    auth.isAuthenticated && auth.user?.id
      ? `${auth.user.id}:${auth.accountGeneration}`
      : null;
  const previousAccountKeyRef = useRef<string | null>(accountKey);
  useEffect(() => {
    if (previousAccountKeyRef.current !== accountKey) {
      previousAccountKeyRef.current = accountKey;
      disposeController(true);
      mobileVoiceCallStore.setTargetAndSnapshot(null, {
        phase: 'idle',
        callId: null,
        muted: false,
        level: 0,
        transcript: '',
        callRecord: null,
        modelName: '',
        voice: '',
        reconnecting: null,
        speakerFiltered: false,
        exitCountdown: null,
        error: null,
      });
    }
  }, [accountKey, disposeController]);

  // Pause & release hardware mic/speaker when app moves to the background.
  // Calls remain active across phone screen lock whenever initiated from CarPlay
  // or Apple Watch, or while CarPlay is actively connected.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      setAppActive(next === 'active');
      if (
        next === 'background' &&
        activeTargetRef.current?.origin !== 'carplay' &&
        activeTargetRef.current?.origin !== 'watch' &&
        !mobileVoiceCallStore.getState().carPlayConnected
      ) {
        void controllerRef.current?.pauseForBackground();
      }
    });
    return () => sub.remove();
  }, []);

  // Dynamically opt phone-originated calls into background retention when CarPlay
  // connects mid-call, and release retention cleanly when CarPlay disconnects.
  useEffect(() => {
    const controller = controllerRef.current;
    const target = activeTargetRef.current;
    if (!controller || !target || target.origin === 'carplay' || target.origin === 'watch') return;
    const phase = callState.snapshot.phase;
    const isLive = phase !== 'idle' && phase !== 'paused' && phase !== 'error';
    if (!isLive) return;
    if (callState.carPlayConnected) {
      if (carPlayRetentionControllerRef.current !== controller) {
        carPlayRetentionControllerRef.current = controller;
        if (!backgroundHoldRef.current) {
          backgroundHoldRef.current = holdBackgroundRef.current?.() ?? null;
        }
        controller.setAllowBackground(true);
      }
    } else if (carPlayRetentionControllerRef.current === controller) {
      carPlayRetentionControllerRef.current = null;
      controller.setAllowBackground(false);
      takeBackgroundHold()?.();
      if (AppState.currentState === 'background') {
        void controller.pauseForBackground();
      }
    }
  }, [callState.carPlayConnected, callState.snapshot.phase, takeBackgroundHold]);

  useEffect(() => {
    if (!callState.target) {
      setSettingsMounted(false);
      return;
    }
    if (callState.settingsOpen) {
      setSettingsMounted(true);
    }
  }, [callState.target, callState.settingsOpen]);

  // Notify controller if the host device permanently disconnects or revokes access.
  useEffect(() => {
    return subscribeRemoteVoiceCallHostDisconnected((deviceId) => {
      if (activeTargetRef.current?.deviceId === deviceId) {
        controllerRef.current?.handleHostDisconnected();
      }
    });
  }, []);

  const showFloating =
    appActive &&
    mobileVoiceCallStore.isActiveOrVisible(callState) &&
    !(
      (callState.target?.origin === 'carplay' || callState.target?.origin === 'watch') &&
      callState.snapshot.phase === 'error'
    ) &&
    !(
      callState.inlineOwner &&
      callState.target &&
      callState.inlineOwner.deviceId === callState.target.deviceId &&
      callState.inlineOwner.sessionId === callState.target.sessionId
    );

  const openActiveSession = useCallback(() => {
    const target = callState.target;
    if (!target) return;
    router.push({
      pathname: '/sessions/[sessionId]',
      params: {
        sessionId: target.sessionId,
        deviceId: target.deviceId,
        deviceName: target.deviceName,
      },
    });
  }, [callState.target, router]);

  const settingsHostOnline = callState.target
    ? deviceLink.getPresenceAvailability(callState.target.deviceId) !== false
    : false;

  return (
    <>
      {showFloating ? (
        <View
          pointerEvents="box-none"
          style={[styles.floatingHost, { bottom: insets.bottom + spacing.lg }]}
        >
          <MobileVoiceCallBar mode="floating" onOpenSession={openActiveSession} />
        </View>
      ) : null}
      <MobileVoiceCallTranscriptSheet />
      {callState.target && (callState.settingsOpen || settingsMounted) ? (
        <MobileVoiceSettingsSheet
          visible={callState.settingsOpen}
          deviceId={callState.target.deviceId}
          deviceName={callState.target.deviceName}
          botId={callState.target.botId}
          botName={callState.target.botName}
          online={settingsHostOnline}
          onClose={() => mobileVoiceCallStore.closeSettings()}
          onClosed={() => setSettingsMounted(false)}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  floatingHost: {
    alignItems: 'center',
    left: 0,
    paddingHorizontal: spacing.lg,
    position: 'absolute',
    right: 0,
  },
});
