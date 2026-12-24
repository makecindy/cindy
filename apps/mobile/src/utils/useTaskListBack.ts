import { useCallback, useContext, useEffect, useState } from 'react';
import { useNavigation, useRouter } from 'expo-router';
import { Keyboard } from 'react-native';
import { stackBackMatchesTaskListReturn } from '@/session/sessionDrawerNavigation';
import { taskListScreenAnimation } from '@/session/taskListNavigationPolicy';
import { homeDismissCount } from '@/session/teammateNavigation';
import { TaskListTransitionContext } from '@/session/SessionDrawerNavigationContext';

export function useTaskListBack(options: { singleLevelHomeBack?: () => void } = {}): () => void {
  const router = useRouter();
  const navigation = useNavigation();
  const transition = useContext(TaskListTransitionContext);
  const singleLevelHomeBack = options.singleLevelHomeBack;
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
    if (singleLevelHomeBack) {
      const state = navigation.getState();
      if (state && state.index > 0 && stackBackMatchesTaskListReturn(state)
        && taskListScreenAnimation(state.routes[state.index].params) === 'default') {
        if (navigation.isFocused?.() === false) return;
        singleLevelHomeBack();
        return;
      }
    }
    if (transition?.(go) !== true) go();
  }, [navigation, router, singleLevelHomeBack, transition]);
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
