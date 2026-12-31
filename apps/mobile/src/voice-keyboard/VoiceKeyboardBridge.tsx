import { useEffect, useRef } from 'react';
import * as Linking from 'expo-linking';
import { AppState } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import { getNativeVoiceKeyboardModule, isVoiceKeyboardNativeAvailable } from './native';
import {
  consumePendingVoiceKeyboardArm,
  isVoiceKeyboardArmDeepLink,
  parseVoiceKeyboardCommand,
} from './protocol';
import { VoiceKeyboardRunner } from './voiceKeyboardRunner';

export function VoiceKeyboardBridge() {
  const { isAuthenticated, getAccessToken, refreshAccessToken, apiFetch } = useAuth();
  const authRef = useRef({ isAuthenticated, getAccessToken, refreshAccessToken, apiFetch });
  authRef.current = { isAuthenticated, getAccessToken, refreshAccessToken, apiFetch };

  useEffect(() => {
    if (!isVoiceKeyboardNativeAvailable()) return;
    const native = getNativeVoiceKeyboardModule();
    if (!native) return;

    const runner = new VoiceKeyboardRunner({
      native,
      isAuthenticated: () => authRef.current.isAuthenticated,
      getAccessToken: () => authRef.current.getAccessToken(),
      refreshAccessToken: () => authRef.current.refreshAccessToken(),
      apiFetch: (path, options) => authRef.current.apiFetch(path, options),
    });

    const handleUrl = (url: string | null | undefined) => {
      if (!isVoiceKeyboardArmDeepLink(url)) return;
      consumePendingVoiceKeyboardArm();
      runner.arm();
    };

    if (consumePendingVoiceKeyboardArm()) {
      runner.arm();
    }
    void Linking.getInitialURL().then(handleUrl).catch(() => undefined);
    const linkSub = Linking.addEventListener('url', ({ url }) => handleUrl(url));

    const commandSub = native.addListener?.('onCommand', ({ json }) => {
      const parsed = parseVoiceKeyboardCommand(json);
      if (parsed) void runner.handleCommand(parsed);
    });

    const expiredSub = native.addListener?.('onArmedExpired', () => {
      runner.publishIdle();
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
      linkSub.remove();
      commandSub?.remove();
      expiredSub?.remove();
      appStateSub.remove();
      void runner.dispose();
    };
  }, []);

  return null;
}
