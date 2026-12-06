import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  AppState,
  Keyboard,
  PanResponder,
  Platform,
  StyleSheet,
  useWindowDimensions,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/auth/AuthContext';
import { native as carPlayNative } from '@/carplay/native';
import { useScreenReaderEnabled } from '@/hooks/useScreenReaderEnabled';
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
import { MobileVoiceCallBar, MobileVoiceCallPill } from './MobileVoiceCallBar';
import { MobileVoiceCallTranscriptSheet } from './MobileVoiceCallTranscriptSheet';
import { MobileVoiceSettingsSheet } from './MobileVoiceSettingsSheet';
import {
  mobileVoiceCallStore,
  useMobileVoiceCallState,
  type ActiveMobileVoiceCallTarget,
} from './mobileVoiceCallStore';

import {
  clampFloatingY,
  DOCK_SNAP_THRESHOLD,
  resolveCollapsedPillSnapX,
  shouldSnapFloatingBarToDock,
  TOP_DOCK_HEADER_OFFSET,
} from './mobileVoiceFloatingGeometry';

const TAP_SLOP = 6;
const DEFAULT_FLOATING_BAR_HEIGHT = 64;
const DEFAULT_PILL_WIDTH = 128;
const PILL_HEIGHT = 40;

type FloatingOverlayMode = 'docked' | 'floating' | 'collapsed';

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
  const { width: windowWidth, height: windowHeight } = useWindowDimensions();
  const callState = useMobileVoiceCallState();
  const [appActive, setAppActive] = useState(() => AppState.currentState === 'active');
  const [settingsMounted, setSettingsMounted] = useState(false);
  const [floatingMode, setFloatingMode] = useState<FloatingOverlayMode>('docked');
  const [barHeight, setBarHeight] = useState(DEFAULT_FLOATING_BAR_HEIGHT);
  const [pillWidth, setPillWidth] = useState(DEFAULT_PILL_WIDTH);
  const [keyboardHeight, setKeyboardHeight] = useState(0);

  const dockTop = insets.top + TOP_DOCK_HEADER_OFFSET;
  const maxBarY = Math.max(
    dockTop,
    windowHeight - keyboardHeight - Math.max(insets.bottom, spacing.md) - barHeight - spacing.sm,
  );
  const maxPillY = Math.max(
    dockTop,
    windowHeight - keyboardHeight - Math.max(insets.bottom, spacing.md) - PILL_HEIGHT - spacing.sm,
  );

  const floatingModeRef = useRef<FloatingOverlayMode>(floatingMode);
  floatingModeRef.current = floatingMode;
  const dockTopRef = useRef(dockTop);
  dockTopRef.current = dockTop;
  const maxBarYRef = useRef(maxBarY);
  maxBarYRef.current = maxBarY;
  const maxPillYRef = useRef(maxPillY);
  maxPillYRef.current = maxPillY;
  const windowWidthRef = useRef(windowWidth);
  windowWidthRef.current = windowWidth;
  const pillWidthRef = useRef(pillWidth);
  pillWidthRef.current = pillWidth;

  const barYRef = useRef(dockTop);
  const barDragStartYRef = useRef(dockTop);
  const barYAnim = useRef(new Animated.Value(dockTop)).current;

  const pillEdgeRef = useRef<'left' | 'right'>('right');
  const pillPosRef = useRef({
    x: Math.max(spacing.md, windowWidth - DEFAULT_PILL_WIDTH - spacing.md),
    y: dockTop,
  });
  const pillDragStartRef = useRef({ ...pillPosRef.current });
  const pillAnim = useRef(new Animated.ValueXY(pillPosRef.current)).current;
  const pendingGlobalVoiceDeviceIdRef = useRef<string | null>(null);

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
  const screenReaderEnabled = useScreenReaderEnabled();
  const screenReaderEnabledRef = useRef(screenReaderEnabled);
  screenReaderEnabledRef.current = screenReaderEnabled;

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
        // Suppress automatic spoken greeting on Phone when VoiceOver/TalkBack is
        // active so it does not collide with live-region "Listening" announcements.
        shouldPlayOpeningGreeting: () => isCarPlay || isWatch || !screenReaderEnabledRef.current,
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
      finishUtterance: () => {
        void controllerRef.current?.finishUtterance();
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

  const navigateToGlobalVoiceSettings = useCallback(
    (deviceId: string) => {
      router.push({
        pathname: '/settings/voice',
        params: { deviceId },
      });
    },
    [router],
  );

  useEffect(() => {
    if (!callState.target) {
      setSettingsMounted(false);
      pendingGlobalVoiceDeviceIdRef.current = null;
      return;
    }
    if (callState.settingsOpen) {
      if (!callState.target.botId) {
        // Ordinary task calls inherit global voice settings directly.
        const targetDeviceId = callState.target.deviceId;
        mobileVoiceCallStore.closeSettings();
        navigateToGlobalVoiceSettings(targetDeviceId);
        return;
      }
      setSettingsMounted(true);
    }
  }, [callState.target, callState.settingsOpen, navigateToGlobalVoiceSettings]);

  // Notify controller if the host device permanently disconnects or revokes access.
  useEffect(() => {
    return subscribeRemoteVoiceCallHostDisconnected((deviceId) => {
      if (activeTargetRef.current?.deviceId === deviceId) {
        controllerRef.current?.handleHostDisconnected();
      }
    });
  }, []);

  // Track software keyboard height so dragged floating overlays never sit underneath it.
  useEffect(() => {
    const showEvent = Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow';
    const hideEvent = Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide';
    const showSub = Keyboard.addListener(showEvent, (event) => {
      setKeyboardHeight(event.endCoordinates?.height ?? 0);
    });
    const hideSub = Keyboard.addListener(hideEvent, () => {
      setKeyboardHeight(0);
    });
    return () => {
      showSub.remove();
      hideSub.remove();
    };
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

  // Reset floating dock mode when a call ends or switches sessions.
  const activeCallKey = callState.target
    ? `${callState.target.deviceId}:${callState.target.sessionId}`
    : null;
  useEffect(() => {
    setFloatingMode('docked');
    barYRef.current = dockTopRef.current;
    barYAnim.setValue(dockTopRef.current);
  }, [activeCallKey, barYAnim]);

  // Auto-expand collapsed pill when an attention-requiring banner appears.
  const requiresAttentionBanner =
    callState.snapshot.phase === 'error' ||
    callState.snapshot.phase === 'paused' ||
    Boolean(callState.snapshot.reconnecting) ||
    Boolean(callState.snapshot.exitCountdown);
  useEffect(() => {
    if (requiresAttentionBanner && floatingMode === 'collapsed') {
      setFloatingMode('docked');
      barYRef.current = dockTopRef.current;
      Animated.spring(barYAnim, {
        toValue: dockTopRef.current,
        useNativeDriver: true,
        damping: 22,
        stiffness: 240,
      }).start();
    }
  }, [requiresAttentionBanner, floatingMode, barYAnim]);

  // Keep docked/floating Y and collapsed pill position clamped across rotation & keyboard changes.
  useEffect(() => {
    if (floatingMode === 'docked') {
      barYRef.current = dockTop;
      barYAnim.setValue(dockTop);
    } else if (floatingMode === 'floating') {
      const clampedY = clampFloatingY(barYRef.current, dockTop, maxBarY);
      if (clampedY !== barYRef.current) {
        barYRef.current = clampedY;
        Animated.spring(barYAnim, {
          toValue: clampedY,
          useNativeDriver: true,
          damping: 22,
          stiffness: 240,
        }).start();
      }
    } else if (floatingMode === 'collapsed') {
      const nextX =
        pillEdgeRef.current === 'left'
          ? spacing.md
          : Math.max(spacing.md, windowWidth - pillWidth - spacing.md);
      const nextY = clampFloatingY(pillPosRef.current.y, dockTop, maxPillY);
      pillPosRef.current = { x: nextX, y: nextY };
      pillAnim.setValue({ x: nextX, y: nextY });
    }
  }, [barYAnim, dockTop, floatingMode, maxBarY, maxPillY, pillAnim, pillWidth, windowWidth]);

  // Publish top dock inset while the bar is docked so Home, Settings, and other chats push
  // their content cleanly underneath with zero occlusion.
  useEffect(() => {
    const inset = showFloating && floatingMode === 'docked' ? barHeight + spacing.sm : 0;
    mobileVoiceCallStore.setFloatingDockTopInset(inset);
    return () => {
      mobileVoiceCallStore.setFloatingDockTopInset(0);
    };
  }, [showFloating, floatingMode, barHeight]);

  const barPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, gesture) =>
          Math.abs(gesture.dy) > TAP_SLOP && Math.abs(gesture.dy) >= Math.abs(gesture.dx),
        onPanResponderGrant: () => {
          barDragStartYRef.current = barYRef.current;
        },
        onPanResponderMove: (_, gesture) => {
          const nextY = clampFloatingY(
            barDragStartYRef.current + gesture.dy,
            dockTopRef.current,
            maxBarYRef.current,
          );
          barYRef.current = nextY;
          barYAnim.setValue(nextY);
          if (
            floatingModeRef.current === 'docked' &&
            nextY > dockTopRef.current + DOCK_SNAP_THRESHOLD
          ) {
            setFloatingMode('floating');
          }
        },
        onPanResponderRelease: (_, gesture) => {
          const currentY = clampFloatingY(
            barDragStartYRef.current + gesture.dy,
            dockTopRef.current,
            maxBarYRef.current,
          );
          if (shouldSnapFloatingBarToDock(currentY, dockTopRef.current, gesture.vy)) {
            barYRef.current = dockTopRef.current;
            setFloatingMode('docked');
            Animated.spring(barYAnim, {
              toValue: dockTopRef.current,
              useNativeDriver: true,
              damping: 22,
              stiffness: 240,
            }).start();
          } else {
            barYRef.current = currentY;
            setFloatingMode('floating');
            Animated.spring(barYAnim, {
              toValue: currentY,
              useNativeDriver: true,
              damping: 22,
              stiffness: 240,
            }).start();
          }
        },
        onPanResponderTerminate: () => {
          const currentY = clampFloatingY(barYRef.current, dockTopRef.current, maxBarYRef.current);
          const snapDock = shouldSnapFloatingBarToDock(currentY, dockTopRef.current, 0);
          const targetY = snapDock ? dockTopRef.current : currentY;
          barYRef.current = targetY;
          setFloatingMode(snapDock ? 'docked' : 'floating');
          Animated.spring(barYAnim, {
            toValue: targetY,
            useNativeDriver: true,
            damping: 22,
            stiffness: 240,
          }).start();
        },
      }),
    [barYAnim],
  );

  const pillPanResponder = useMemo(
    () =>
      PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onMoveShouldSetPanResponder: (_, gesture) =>
          Math.hypot(gesture.dx, gesture.dy) > TAP_SLOP,
        onPanResponderGrant: () => {
          pillDragStartRef.current = { ...pillPosRef.current };
        },
        onPanResponderMove: (_, gesture) => {
          const maxX = Math.max(spacing.sm, windowWidthRef.current - pillWidthRef.current - spacing.sm);
          const nextX = Math.max(spacing.sm, Math.min(maxX, pillDragStartRef.current.x + gesture.dx));
          const nextY = clampFloatingY(
            pillDragStartRef.current.y + gesture.dy,
            dockTopRef.current,
            maxPillYRef.current,
          );
          pillPosRef.current = { x: nextX, y: nextY };
          pillAnim.setValue({ x: nextX, y: nextY });
        },
        onPanResponderRelease: (_, gesture) => {
          const rawX = pillDragStartRef.current.x + gesture.dx;
          const clampedY = clampFloatingY(
            pillDragStartRef.current.y + gesture.dy,
            dockTopRef.current,
            maxPillYRef.current,
          );
          const snapped = resolveCollapsedPillSnapX(
            rawX,
            pillWidthRef.current,
            windowWidthRef.current,
            spacing.md,
            gesture.vx,
          );
          pillEdgeRef.current = snapped.edge;
          pillPosRef.current = { x: snapped.x, y: clampedY };
          Animated.spring(pillAnim, {
            toValue: { x: snapped.x, y: clampedY },
            useNativeDriver: true,
            damping: 22,
            stiffness: 240,
          }).start();
        },
        onPanResponderTerminate: () => {
          const snapped = resolveCollapsedPillSnapX(
            pillPosRef.current.x,
            pillWidthRef.current,
            windowWidthRef.current,
            spacing.md,
            0,
          );
          const clampedY = clampFloatingY(
            pillPosRef.current.y,
            dockTopRef.current,
            maxPillYRef.current,
          );
          pillEdgeRef.current = snapped.edge;
          pillPosRef.current = { x: snapped.x, y: clampedY };
          Animated.spring(pillAnim, {
            toValue: { x: snapped.x, y: clampedY },
            useNativeDriver: true,
            damping: 22,
            stiffness: 240,
          }).start();
        },
      }),
    [pillAnim],
  );

  const handleCollapseBar = useCallback(() => {
    const targetX =
      pillEdgeRef.current === 'left'
        ? spacing.md
        : Math.max(spacing.md, windowWidthRef.current - pillWidthRef.current - spacing.md);
    const targetY = clampFloatingY(barYRef.current, dockTopRef.current, maxPillYRef.current);
    pillPosRef.current = { x: targetX, y: targetY };
    pillAnim.setValue({ x: targetX, y: targetY });
    setFloatingMode('collapsed');
  }, [pillAnim]);

  const handleExpandPill = useCallback(() => {
    const targetY = clampFloatingY(pillPosRef.current.y, dockTopRef.current, maxBarYRef.current);
    const snapDock = shouldSnapFloatingBarToDock(targetY, dockTopRef.current, 0);
    const finalY = snapDock ? dockTopRef.current : targetY;
    barYRef.current = finalY;
    barYAnim.setValue(finalY);
    setFloatingMode(snapDock ? 'docked' : 'floating');
  }, [barYAnim]);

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

  const handleOpenGlobalSettingsFromSheet = useCallback(() => {
    const deviceId = callState.target?.deviceId;
    if (!deviceId) return;
    if (Platform.OS === 'ios') {
      pendingGlobalVoiceDeviceIdRef.current = deviceId;
      mobileVoiceCallStore.closeSettings();
    } else {
      mobileVoiceCallStore.closeSettings();
      navigateToGlobalVoiceSettings(deviceId);
    }
  }, [callState.target?.deviceId, navigateToGlobalVoiceSettings]);

  const handleSettingsSheetClosed = useCallback(() => {
    setSettingsMounted(false);
    const pendingDeviceId = pendingGlobalVoiceDeviceIdRef.current;
    pendingGlobalVoiceDeviceIdRef.current = null;
    if (pendingDeviceId) {
      navigateToGlobalVoiceSettings(pendingDeviceId);
    }
  }, [navigateToGlobalVoiceSettings]);

  return (
    <>
      {showFloating ? (
        floatingMode === 'collapsed' ? (
          <Animated.View
            onLayout={(event) => {
              const measured = Math.ceil(event.nativeEvent.layout.width);
              if (measured > 0 && measured !== pillWidth) {
                setPillWidth(measured);
              }
            }}
            pointerEvents="box-none"
            style={[
              styles.collapsedPillHost,
              { transform: pillAnim.getTranslateTransform() },
            ]}
          >
            <MobileVoiceCallPill
              onExpand={handleExpandPill}
              panHandlers={pillPanResponder.panHandlers}
            />
          </Animated.View>
        ) : (
          <Animated.View
            onLayout={(event) => {
              const measured = Math.ceil(event.nativeEvent.layout.height);
              if (measured > 0 && measured !== barHeight) {
                setBarHeight(measured);
              }
            }}
            pointerEvents="box-none"
            style={[
              styles.floatingHost,
              { transform: [{ translateY: barYAnim }] },
            ]}
          >
            <MobileVoiceCallBar
              mode="floating"
              onOpenSession={openActiveSession}
              onCollapse={handleCollapseBar}
              dragPanHandlers={barPanResponder.panHandlers}
            />
          </Animated.View>
        )
      ) : null}
      <MobileVoiceCallTranscriptSheet />
      {callState.target?.botId && (callState.settingsOpen || settingsMounted) ? (
        <MobileVoiceSettingsSheet
          visible={callState.settingsOpen}
          deviceId={callState.target.deviceId}
          deviceName={callState.target.deviceName}
          botId={callState.target.botId}
          botName={callState.target.botName}
          online={settingsHostOnline}
          onClose={() => mobileVoiceCallStore.closeSettings()}
          onClosed={handleSettingsSheetClosed}
          onOpenGlobalVoiceSettings={handleOpenGlobalSettingsFromSheet}
        />
      ) : null}
    </>
  );
}

const styles = StyleSheet.create({
  floatingHost: {
    alignItems: 'center',
    left: 0,
    paddingHorizontal: spacing.md,
    position: 'absolute',
    right: 0,
    top: 0,
    zIndex: 50,
  },
  collapsedPillHost: {
    left: 0,
    position: 'absolute',
    top: 0,
    zIndex: 50,
  },
});
