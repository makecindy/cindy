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
) => void;

export function useGuardedPush(navigate?: GuardedNavigationAction): (href: Href, onAccepted?: () => void) => void {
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
    if (navigation.isFocused() === false) return;
    if (!forwardNavigationLock.shouldAllow(navigationTargetKey(href))) return;
    if (navigate) navigate(href, navigation, onAccepted);
    else {
      router.push(href);
      onAccepted?.();
    }
  }, [navigation, router, navigate]);
}

function useActionNavigation() {
  const routeNavigation = useNavigation();
  return useContext(NavigationActionContext) ?? routeNavigation;
}
