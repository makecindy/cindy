import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { playHaptic } from '@/platform/haptics';
import { getActiveNativeModalCount, hasActiveNativeModal } from './nativeModalPresentation';
import { useTaskDrawerPresentation } from './TaskDrawerPresentation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useIsFocused } from 'expo-router/react-navigation';
import { BackHandler, Platform } from 'react-native';
import { useSessionListDrawerMotion } from './SessionListDrawer';

export function useConversationTaskDrawer({ enabled, persistent, width, onSwipeBack }: {
  enabled: boolean; persistent: boolean; width: number; onSwipeBack?: () => void;
}) {
  const focused = useIsFocused();
  const presentation = useTaskDrawerPresentation();
  const [sessionListDrawerOpen, setSessionListDrawerOpen] = useState(false);
  const [sessionListDrawerOverlayMounted, setSessionListDrawerOverlayMounted] = useState(false);
  const sessionListDrawerWidthRef = useRef(width);
  if (enabled) sessionListDrawerWidthRef.current = width;
  const pendingDrawerNavigationRef = useRef<(() => void) | null>(null);
  const sessionListDrawerClosingRef = useRef(false);
  const sessionListDrawerShownRef = useRef(false);
  const showSessionListDrawer = useCallback((feedback: boolean): boolean => {
    const blockedReason = !focused ? 'unfocused'
      : !enabled ? 'disabled'
        : persistent ? 'persistent'
          : presentation?.isExiting() ? 'exiting'
            : pendingDrawerNavigationRef.current ? 'pending-navigation'
              : sessionListDrawerShownRef.current && !sessionListDrawerClosingRef.current ? 'already-open'
                : hasActiveNativeModal() ? 'native-modal-active' : null;
    if (blockedReason) {
      mobileDebugLog('info', 'lifecycle', 'task drawer open blocked', {
        reason: blockedReason,
        source: feedback ? 'button' : 'pull',
        activeNativeModals: getActiveNativeModalCount(),
      });
      return false;
    }
    if (feedback) playHaptic('commit');
    sessionListDrawerClosingRef.current = false;
    sessionListDrawerShownRef.current = true;
    setSessionListDrawerOverlayMounted(true);
    setSessionListDrawerOpen(true);
    mobileDebugLog('info', 'lifecycle', 'task drawer state', {
      phase: 'open',
      source: feedback ? 'button' : 'pull',
    });
    return true;
  }, [focused, persistent, enabled, presentation]);
  const openSessionListDrawer = useCallback(() => { showSessionListDrawer(true); }, [showSessionListDrawer]);
  const sessionListDrawerFloating = enabled && !persistent;
  const nativeSwipeBack = Platform.OS === 'ios' && !!onSwipeBack;
  const stackGestureEnabled = !sessionListDrawerOverlayMounted && (!sessionListDrawerFloating || nativeSwipeBack);
  const localMotion = useSessionListDrawerMotion();
  const sessionListDrawerMotion = presentation?.motion ?? localMotion;
  const sessionListDrawerOpenCommittedRef = useRef(false);
  useLayoutEffect(() => {
    if (sessionListDrawerOpen) sessionListDrawerOpenCommittedRef.current = true;
    else if (!sessionListDrawerOverlayMounted) sessionListDrawerOpenCommittedRef.current = false;
  }, [sessionListDrawerOpen, sessionListDrawerOverlayMounted]);
  const settleSessionListDrawerPull = useCallback(() => {
    if (!sessionListDrawerShownRef.current || sessionListDrawerClosingRef.current) return;
    if (!sessionListDrawerOpenCommittedRef.current) {
      sessionListDrawerShownRef.current = false;
      setSessionListDrawerOpen(false);
      setSessionListDrawerOverlayMounted(false);
      mobileDebugLog('info', 'lifecycle', 'task drawer state', { phase: 'pull-cancel-early' });
      return;
    }
    sessionListDrawerClosingRef.current = true;
    setSessionListDrawerOpen(false);
    mobileDebugLog('info', 'lifecycle', 'task drawer state', { phase: 'pull-cancel' });
  }, []);
  const pullSessionListDrawer = useCallback(() => showSessionListDrawer(false), [showSessionListDrawer]);
  const endSessionListDrawerPull = useCallback((opened: boolean) => {
    if (opened && sessionListDrawerShownRef.current && !sessionListDrawerClosingRef.current) playHaptic('commit');
  }, []);
  const drawerGestureOptions = {
    motion: sessionListDrawerMotion,
    enabled: sessionListDrawerFloating && !nativeSwipeBack && focused,
    overlayMounted: sessionListDrawerOverlayMounted,
    canStart: !sessionListDrawerOverlayMounted
      || (!sessionListDrawerOpen && !pendingDrawerNavigationRef.current && !presentation?.isExiting()),
    onSwipeBack: nativeSwipeBack ? undefined : onSwipeBack,
    width: sessionListDrawerWidthRef.current,
    onOpen: pullSessionListDrawer,
    onCancel: settleSessionListDrawerPull,
    onSettle: endSessionListDrawerPull,
  };
  const closeSessionListDrawer = useCallback(() => {
    if (!sessionListDrawerOverlayMounted) return;
    if (sessionListDrawerClosingRef.current) return;
    sessionListDrawerClosingRef.current = true;
    setSessionListDrawerOpen(false);
    mobileDebugLog('info', 'lifecycle', 'task drawer state', { phase: 'close' });
  }, [sessionListDrawerOverlayMounted]);
  useEffect(() => {
    if (!enabled && sessionListDrawerOverlayMounted) closeSessionListDrawer();
  }, [closeSessionListDrawer, sessionListDrawerOverlayMounted, enabled]);
  useEffect(() => {
    if (Platform.OS !== 'android' || !sessionListDrawerOverlayMounted || sessionListDrawerOpen) return;
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => subscription.remove();
  }, [sessionListDrawerOpen, sessionListDrawerOverlayMounted]);
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
  const queueDrawerNavigation = useCallback((action: () => boolean | void) => {
    if (presentation?.isExiting() || sessionListDrawerClosingRef.current || pendingDrawerNavigationRef.current) return false;
    if (!sessionListDrawerShownRef.current) {
      if (persistent) return action();
      mobileDebugLog('info', 'lifecycle', 'task drawer state', { phase: 'navigate-after-close', focused: focusedRef.current });
      return focusedRef.current ? action() : false;
    }
    sessionListDrawerClosingRef.current = true;
    setSessionListDrawerOpen(false);
    if (presentation?.navigate(action)) return;
    pendingDrawerNavigationRef.current = action;
  }, [persistent, presentation]);
  const persistentRef = useRef(persistent);
  persistentRef.current = persistent;
  const handleSessionListDrawerClosed = useCallback(() => {
    if (
      focusedRef.current
      && !persistentRef.current
      && sessionListDrawerShownRef.current
      && !sessionListDrawerClosingRef.current
      && !pendingDrawerNavigationRef.current
    ) {
      return;
    }
    const action = pendingDrawerNavigationRef.current;
    sessionListDrawerClosingRef.current = false;
    setSessionListDrawerOpen(false);
    setSessionListDrawerOverlayMounted(false);
    sessionListDrawerShownRef.current = false;
    mobileDebugLog('info', 'lifecycle', 'task drawer state', { phase: 'closed', hasPendingNavigation: !!action });
    if (!action) return;
    pendingDrawerNavigationRef.current = null;
    action();
  }, []);
  useLayoutEffect(() => {
    if (focused || !sessionListDrawerOverlayMounted) return;
    pendingDrawerNavigationRef.current = null;
    handleSessionListDrawerClosed();
  }, [focused, sessionListDrawerOverlayMounted, handleSessionListDrawerClosed]);
  useEffect(() => {
    if (!persistent || !sessionListDrawerOverlayMounted) return;
    setSessionListDrawerOpen(false);
    closeSessionListDrawer();
  }, [persistent, sessionListDrawerOverlayMounted, closeSessionListDrawer]);
  return { stackGestureEnabled, sessionListDrawerOpen, sessionListDrawerOverlayMounted, sessionListDrawerWidthRef, sessionListDrawerClosingRef, pendingDrawerNavigationRef, openSessionListDrawer, closeSessionListDrawer, sessionListDrawerFloating, sessionListDrawerMotion, drawerGestureOptions, queueDrawerNavigation, handleSessionListDrawerClosed };
}
