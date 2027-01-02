import { useEffect, useRef } from 'react';
import * as Linking from 'expo-linking';
import { AppState } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import {
  resolveMobileVoiceRecordingPermission,
  waitForMobileVoiceAppActive,
} from '@/session/mobileVoiceStartup';
import { getNativeVoiceKeyboardModule, isVoiceKeyboardNativeAvailable } from './native';
import {
  consumePendingVoiceKeyboardArm,
  isVoiceKeyboardArmDeepLink,
  parseVoiceKeyboardCommand,
} from './protocol';
import {
  notifyVoiceKeyboardStateChanged,
  registerVoiceKeyboardBridge,
} from './voiceKeyboardController';
import { VoiceKeyboardRunner } from './voiceKeyboardRunner';

async function requestVoiceKeyboardMicrophonePermission(signal: AbortSignal): Promise<boolean> {
  const { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } = await import(
    'expo-audio'
  );
  if (signal.aborted) return false;
  const isAppActive = () => AppState.currentState === 'active';
  const subscribeToAppState = (listener: (state: string) => void) => {
    const sub = AppState.addEventListener('change', (next) => listener(next));
    return () => sub.remove();
  };
  if (!isAppActive()) {
    const becameActive = await waitForMobileVoiceAppActive({
      isAppActive,
      subscribe: subscribeToAppState,
      signal,
    });
    if (!becameActive || signal.aborted) return false;
  }
  const result = await resolveMobileVoiceRecordingPermission({
    getPermission: getRecordingPermissionsAsync,
    requestPermission: requestRecordingPermissionsAsync,
    isRequestCurrent: () => !signal.aborted,
    isAppActive,
    subscribeToAppState,
    signal,
    waitForAppActive: () =>
      waitForMobileVoiceAppActive({
        isAppActive,
        subscribe: subscribeToAppState,
        signal,
      }),
  });
  return result === 'granted';
}

export function VoiceKeyboardBridge() {
  const { isAuthenticated, getAccessToken, refreshAccessToken, apiFetch } = useAuth();
  const authRef = useRef({ isAuthenticated, getAccessToken, refreshAccessToken, apiFetch });
  authRef.current = { isAuthenticated, getAccessToken, refreshAccessToken, apiFetch };

  useEffect(() => {
    if (!isVoiceKeyboardNativeAvailable()) return;
    const native = getNativeVoiceKeyboardModule();
    if (!native) return;

    const unmountAbort = new AbortController();
    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => authRef.current.isAuthenticated,
      getAccessToken: () => authRef.current.getAccessToken(),
      refreshAccessToken: () => authRef.current.refreshAccessToken(),
      apiFetch: (path, options) => authRef.current.apiFetch(path, options),
      ensureMicrophonePermission: () =>
        requestVoiceKeyboardMicrophonePermission(unmountAbort.signal),
    });

    const unregisterBridge = registerVoiceKeyboardBridge({
      arm: () => runner.arm(),
      disarm: () => runner.disarm(),
    });

    const armFromExternalTrigger = () => {
      void runner.arm().finally(() => {
        notifyVoiceKeyboardStateChanged();
      });
    };

    const handleUrl = (url: string | null | undefined) => {
      if (!isVoiceKeyboardArmDeepLink(url)) return;
      consumePendingVoiceKeyboardArm();
      armFromExternalTrigger();
    };

    if (consumePendingVoiceKeyboardArm()) {
      armFromExternalTrigger();
    }
    void Linking.getInitialURL().then(handleUrl).catch(() => undefined);
    const linkSub = Linking.addEventListener('url', ({ url }) => handleUrl(url));

    const commandSub = native.addListener?.('onCommand', ({ json }) => {
      const parsed = parseVoiceKeyboardCommand(json);
      if (parsed) void runner.handleCommand(parsed);
    });

    const expiredSub = native.addListener?.('onArmedExpired', () => {
      void runner.handleLeaseExpired().finally(() => {
        notifyVoiceKeyboardStateChanged();
      });
    });

    const appStateSub = AppState.addEventListener('change', (nextState) => {
      if (nextState === 'active') {
        const latest = native.readLatestCommand();
        const parsed = latest ? parseVoiceKeyboardCommand(latest) : null;
        if (parsed && parsed.action === 'ping') {
          void runner.handleCommand(parsed);
        }
      }
    });

    return () => {
      unregisterBridge();
      unmountAbort.abort();
      linkSub.remove();
      commandSub?.remove();
      expiredSub?.remove();
      appStateSub.remove();
      void runner.dispose();
    };
  }, []);

  return null;
}
