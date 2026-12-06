import { useCallback } from 'react';
import { AppState, Linking } from 'react-native';
import { useFocusEffect, useNavigation, usePathname, useRouter } from 'expo-router';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { subscribeColdStart } from './mobileColdStartCache';
import { claimLastSession, enterSessionList, finishColdStartNavigation, resolveResumeSource, subscribeResumeSources } from './mobileSessionResume';

let initialURL: Promise<string | null | undefined> | undefined;

export function useHomeSessionResume() {
  const navigation = useNavigation();
  const pathname = usePathname();
  const router = useRouter();
  useFocusEffect(useCallback(() => {
    if (pathname !== '/' && pathname !== '/devices') return;
    enterSessionList(pathname === '/devices');
    const owner = getMobileAuthOwner();
    const check = () => {
      if (!navigation.isFocused() || !isMobileAuthOwnerCurrent(owner) || !owner.accountKey || AppState.currentState === 'background') return;
      const target = claimLastSession(pathname === '/');
      if (target) router.push({ pathname: '/sessions/[sessionId]', params: target });
    };
    const stopBlur = navigation.addListener('blur', finishColdStartNavigation);
    const stopDisk = subscribeColdStart(check);
    const stopSources = subscribeResumeSources(check);
    const foreground = AppState.addEventListener('change', state => { if (state === 'active') check(); });
    // Expo synthesizes a root URL for icon launches. React Native returns the
    // actual native intent, distinguishing a user link to "/" from that fallback.
    initialURL ??= Linking.getInitialURL();
    void initialURL.then(url => resolveResumeSource('link', !!url), () => resolveResumeSource('link', true));
    check();
    return () => {
      stopBlur(); stopDisk(); stopSources(); foreground.remove();
    };
  }, [navigation, pathname, router]));
}
