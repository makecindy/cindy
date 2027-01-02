import { NavigationActionContext } from './NavigationActionContext';
import { useCallback, useContext, useEffect, useMemo } from 'react';
import { useFocusEffect, useNavigation, useRouter } from 'expo-router';

import { createRefocusReset, forwardNavigationLock, navigationTargetKey } from './navigationLock';

type Router = ReturnType<typeof useRouter>;
type Href = Parameters<Router['push']>[0];
export type GuardedNavigationAction = (
  href: Href,
  navigation: ReturnType<typeof useActionNavigation>,
  onAccepted?: () => void,
) => boolean | void;

export function useGuardedPush(navigate?: GuardedNavigationAction): (href: Href, onAccepted?: () => void) => boolean | void {
  const router = useRouter();
  const navigation = useActionNavigation();
  useEffect(() => {
    const nav = navigation as unknown as {
      addListener: (type: string, callback: () => void) => () => void;
    };
    return nav.addListener('transitionEnd', () => {
      forwardNavigationLock.reset();
    });
  }, [navigation]);
  const onFocus = useMemo(() => createRefocusReset(forwardNavigationLock), []);
  useFocusEffect(useCallback(() => {
    onFocus();
  }, [onFocus]));
  return useCallback((href: Href, onAccepted?: () => void) => {
    if (navigation.isFocused() === false) return false;
    if (!forwardNavigationLock.shouldAllow(navigationTargetKey(href))) return false;
    if (navigate) return navigate(href, navigation, onAccepted);
    router.push(href);
    onAccepted?.();
  }, [navigation, router, navigate]);
}

export function useNavigationReady(): () => boolean {
  const navigation = useActionNavigation();
  return useCallback(() => navigation.isFocused() !== false && !forwardNavigationLock.held(), [navigation]);
}

function useActionNavigation() {
  const routeNavigation = useNavigation();
  return useContext(NavigationActionContext) ?? routeNavigation;
}
