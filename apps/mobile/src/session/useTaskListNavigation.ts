import { useCallback, useContext, useRef } from 'react';
import { useRouter, type Href } from 'expo-router';
import { useGuardedPush, type GuardedNavigationAction } from '@/utils/useGuardedPush';
import { SessionDrawerNavigationContext, TaskListTransitionContext } from './SessionDrawerNavigationContext';
import { existingDrawerConversationState, isTaskListConversation, taskListDestination } from './taskListNavigationPolicy';

export function useTaskListNavigation({ sidebar, runNavigation }: {
  sidebar: boolean;
  runNavigation?: (action: () => void) => void;
}): (href: Href) => void {
  const router = useRouter();
  const handleHref = useContext(SessionDrawerNavigationContext);
  const switchWithoutAnimation = useContext(TaskListTransitionContext);
  const navigate = useCallback<GuardedNavigationAction>((href, navigation) => {
    const sidebarSwitch = sidebar && isTaskListConversation(href);
    const destination = taskListDestination(href, sidebarSwitch);
    if (handleHref?.(destination)) return;
    if (sidebarSwitch) navigation.setOptions({ animation: 'none' });
    const dispatch = () => {
      if (navigation.isFocused() === false) return;
      const existing = sidebarSwitch ? existingDrawerConversationState(navigation.getState(), destination) : null;
      if (existing) navigation.dispatch({ type: 'RESET', payload: existing });
      else router.push(destination);
    };
    if (sidebarSwitch && switchWithoutAnimation) switchWithoutAnimation(dispatch);
    else dispatch();
  }, [sidebar, router, handleHref, switchWithoutAnimation]);
  const push = useGuardedPush(navigate);
  const host = useRef(runNavigation);
  host.current = runNavigation;
  return useCallback((href: Href) => {
    if (host.current) host.current(() => push(href));
    else push(href);
  }, [push]);
}
