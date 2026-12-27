import { useCallback, useContext, useEffect, useState } from 'react';
import { useNavigation, useRouter } from 'expo-router';
import { Keyboard, Platform } from 'react-native';
import { stackBackMatchesTaskListReturn } from '@/session/sessionDrawerNavigation';
import { homeDismissCount } from '@/session/teammateNavigation';
import { TaskListTransitionContext } from '@/session/SessionDrawerNavigationContext';
import { goBackGuarded } from './backGuard';

export function useTaskListBack(options: { singleLevelHomeBack?: () => void; instantHome?: boolean } = {}): () => void {
  const router = useRouter();
  const navigation = useNavigation();
  const transition = useContext(TaskListTransitionContext);
  const singleLevelHomeBack = options.singleLevelHomeBack;
  const instantHome = options.instantHome === true;
  return useCallback(() => {
    Keyboard.dismiss();
    const go = () => {
      if (navigation.isFocused?.() === false) return;
      const state = navigation.getState();
      const routes = state?.routes.slice(0, state.index + 1) ?? [];
      const count = homeDismissCount(routes);
      if (count !== null) {
        if (count > 0) router.dismiss(count);
        return;
      }
      const legacy = routes.findIndex(route => route.name === 'resources/[collectionId]'
        && (route.params as { collectionId?: string } | undefined)?.collectionId === 'teammates');
      if (legacy >= 0) navigation.reset({ ...state, stale: false, index: legacy,
        routes: [...routes.slice(0, legacy), { name: 'devices/index' }],
      } as never);
      else router.dismissTo('/devices');
    };
    const state = navigation.getState();
    const routes = state?.routes.slice(0, state.index + 1) ?? [];
    const currentParams = routes[routes.length - 1]?.params as { taskListEntry?: unknown } | undefined;
    if (!instantHome && homeDismissCount(routes) === 1 && currentParams?.taskListEntry !== 'sidebar'
      && (singleLevelHomeBack || Platform.OS === 'ios')) {
      if (navigation.isFocused?.() === false) return;
      if (singleLevelHomeBack) singleLevelHomeBack();
      else goBackGuarded(router, '/');
      return;
    }
    if (transition?.(go) !== true) go();
  }, [instantHome, navigation, router, singleLevelHomeBack, transition]);
}

export function useTaskListNativeBackMatchesHome(enabled = true): boolean {
  const navigation = useNavigation();
  const readMatches = useCallback(
    () => !enabled || stackBackMatchesTaskListReturn(navigation?.getState?.()),
    [enabled, navigation],
  );
  const [matches, setMatches] = useState(readMatches);
  useEffect(() => {
    setMatches(readMatches());
    if (!enabled || !navigation?.addListener) return;
    return navigation.addListener('state', () => {
      setMatches(readMatches());
    });
  }, [enabled, navigation, readMatches]);
  return matches;
}
