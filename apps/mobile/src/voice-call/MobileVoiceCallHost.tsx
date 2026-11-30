import { useCallback, useEffect, useRef } from 'react';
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

  const controllerRef = useRef<MobileVoiceCallController | null>(null);
  const unsubSnapshotRef = useRef<(() => void) | null>(null);
  const activeTargetRef = useRef<ActiveMobileVoiceCallTarget | null>(null);
  const backgroundHoldRef = useRef<(() => void) | null>(null);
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

  const disposeController = useCallback((endRemote: boolean) => {
    const prev = controllerRef.current;
    controllerRef.current = null;
    unsubSnapshotRef.current?.();
    unsubSnapshotRef.current = null;
    activeTargetRef.current = null;
    const releaseHold = takeBackgroundHold();
    if (prev && endRemote) {
      void prev.end().finally(() => releaseHold?.());
    } else {
      releaseHold?.();
    }
  }, [takeBackgroundHold]);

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
      if (isCarPlay) {
        backgroundHoldRef.current = holdBackgroundRef.current?.() ?? null;
      }
      const controller: MobileVoiceCallController = new MobileVoiceCallController({
        deviceId: target.deviceId,
        botId: target.botId,
        sessionId: target.sessionId,
        locale: localeRef.current,
        isAudioSupported: isMobileVoiceCallAudioSupported,
        requestMicPermission: (): Promise<'granted' | 'denied' | 'cancelled'> =>
          isCarPlay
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
          const preSend =
            isCarPlay && op !== 'end'
              ? () => {
                  if (controllerRef.current !== controller) {
                    throw new Error('call_ended');
                  }
                }
              : opts?.preSend;
          return invokeRef.current(deviceId, channel, args, {
            ...opts,
            ...(isCarPlay ? { background: true } : {}),
            ...(preSend ? { preSend } : {}),
          });
        },
        subscribePush: subscribeRemoteVoiceCallEvent,
        startAudio: (audioOpts) =>
          startMobileVoiceCallAudio({
            ...audioOpts,
            ...(isCarPlay ? { allowBackground: true } : {}),
          }),
        createSpeakerGate: (onFiltered) => createMobileSpeakerGate(onFiltered),
        isQuestionPending: () =>
          mobileVoiceCallStore.isQuestionPending(target.deviceId, target.sessionId),
        getQuestionTarget: () =>
          mobileVoiceCallStore.getQuestionTarget(target.deviceId, target.sessionId),
      });
      controllerRef.current = controller;
      unsubSnapshotRef.current = controller.subscribe(() => {
        if (controllerRef.current !== controller) return;
        syncSnapshot(target, controller.getSnapshot());
      });
      void controller.start();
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
          void controller.end().finally(() => releaseHold?.());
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
  }, [disposeController, startCall, takeBackgroundHold]);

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
  // CarPlay-origin calls remain active while the phone screen is locked; CarPlay's
  // scene lifecycle (resign active, disconnect, interruption) owns ending them.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (next) => {
      if (next === 'background' && activeTargetRef.current?.origin !== 'carplay') {
        void controllerRef.current?.pauseForBackground();
      }
    });
    return () => sub.remove();
  }, []);

  // Notify controller if the host device permanently disconnects or revokes access.
  useEffect(() => {
    return subscribeRemoteVoiceCallHostDisconnected((deviceId) => {
      if (activeTargetRef.current?.deviceId === deviceId) {
        controllerRef.current?.handleHostDisconnected();
      }
    });
  }, []);

  const showFloating =
    mobileVoiceCallStore.isActiveOrVisible(callState) &&
    !(callState.target?.origin === 'carplay' && callState.snapshot.phase === 'error') &&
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
      {callState.target ? (
        <MobileVoiceSettingsSheet
          visible={callState.settingsOpen}
          deviceId={callState.target.deviceId}
          deviceName={callState.target.deviceName}
          botId={callState.target.botId}
          botName={callState.target.botName}
          online={settingsHostOnline}
          onClose={() => mobileVoiceCallStore.closeSettings()}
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
