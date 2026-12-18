import { mobileDebugLog } from '@/debug/mobileDebugLog';
import { playHaptic } from '@/platform/haptics';
import { getActiveNativeModalCount, hasActiveNativeModal, useHasActiveNativeModal } from './nativeModalPresentation';
import { useTaskDrawerPresentation } from './TaskDrawerPresentation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useIsFocused } from 'expo-router/react-navigation';
import { BackHandler, Platform } from 'react-native';
import { useSessionListDrawerMotion, useSessionListDrawerOpenGesture } from './SessionListDrawer';

export function useConversationTaskDrawer({ enabled, persistent, width, onSwipeBack }: {
  enabled: boolean; persistent: boolean; width: number; onSwipeBack?: () => void;
}) {
  const focused = useIsFocused();
  const presentation = useTaskDrawerPresentation();
  const nativeModalActive = useHasActiveNativeModal();
  const [sessionListDrawerOpen, setSessionListDrawerOpen] = useState(false);
  const [sessionListDrawerOverlayMounted, setSessionListDrawerOverlayMounted] = useState(false);
  const sessionListDrawerWidthRef = useRef(width);
  if (enabled) sessionListDrawerWidthRef.current = width;
  const pendingDrawerNavigationRef = useRef<(() => void) | null>(null);
  const sessionListDrawerClosingRef = useRef(false);
  const sessionListDrawerShownRef = useRef(false);
  const showSessionListDrawer = useCallback((feedback: boolean): boolean => {
    if (!focused || !enabled || persistent || presentation?.isExiting() || pendingDrawerNavigationRef.current) return false;
    if (sessionListDrawerShownRef.current && !sessionListDrawerClosingRef.current) return false;
    if (hasActiveNativeModal()) {
      mobileDebugLog('info', 'lifecycle', 'task drawer open blocked', {
        reason: 'native-modal-active',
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
  const [sessionListDrawerPulling, setSessionListDrawerPulling] = useState(false);
  const pullSessionListDrawer = useCallback(() => {
    if (!showSessionListDrawer(false)) return;
    setSessionListDrawerPulling(true);
  }, [showSessionListDrawer]);
  const endSessionListDrawerPull = useCallback((opened: boolean) => {
    setSessionListDrawerPulling(false);
    if (opened && sessionListDrawerShownRef.current && !sessionListDrawerClosingRef.current) playHaptic('commit');
  }, []);
  const sessionListDrawerPullGesture = useSessionListDrawerOpenGesture({
    motion: sessionListDrawerMotion,
    enabled: sessionListDrawerFloating && !nativeSwipeBack && !nativeModalActive
      && (!sessionListDrawerOverlayMounted || sessionListDrawerPulling
        || (!sessionListDrawerOpen && !pendingDrawerNavigationRef.current && !presentation?.isExiting())) && focused,
    onSwipeBack: nativeSwipeBack ? undefined : onSwipeBack,
    width: sessionListDrawerWidthRef.current,
    onOpen: pullSessionListDrawer,
    onCancel: settleSessionListDrawerPull,
    onSettle: endSessionListDrawerPull,
  });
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
  const floatingNavigation = useRef<{ queue: (action: () => void) => void; resized: boolean } | null>(null);
  const queueDrawerNavigation = useCallback((action: () => void) => {
    if (presentation?.isExiting() || pendingDrawerNavigationRef.current) return;
    if (Platform.OS === 'android' && !persistent) {
      const source = floatingNavigation.current;
      if (!sessionListDrawerOpen || source?.queue !== queueDrawerNavigation) return;
      if (source.resized) {
        floatingNavigation.current = null;
        if (sessionListDrawerShownRef.current) pendingDrawerNavigationRef.current = action;
        else action();
        return;
      }
      if (!sessionListDrawerShownRef.current) return;
    }
    if (sessionListDrawerClosingRef.current) return;
    if (persistent && !sessionListDrawerOverlayMounted) { action(); return; }
    sessionListDrawerClosingRef.current = true;
    setSessionListDrawerOpen(false);
    if (presentation?.navigate(action)) return;
    pendingDrawerNavigationRef.current = action;
  }, [persistent, sessionListDrawerOpen, sessionListDrawerOverlayMounted, presentation]);
  useLayoutEffect(() => () => { floatingNavigation.current = null; }, [focused]);
  useLayoutEffect(() => {
    if (Platform.OS !== 'android' || !focused || !sessionListDrawerOpen || sessionListDrawerClosingRef.current) return;
    if (sessionListDrawerFloating) floatingNavigation.current = { queue: queueDrawerNavigation, resized: false };
    else if (floatingNavigation.current) floatingNavigation.current.resized = true;
  }, [focused, sessionListDrawerFloating, sessionListDrawerOpen, queueDrawerNavigation]);
  const persistentRef = useRef(persistent);
  persistentRef.current = persistent;
  const focusedRef = useRef(focused);
  focusedRef.current = focused;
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
    setSessionListDrawerPulling(false);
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
  return { stackGestureEnabled, sessionListDrawerOpen, sessionListDrawerOverlayMounted, sessionListDrawerWidthRef, sessionListDrawerClosingRef, pendingDrawerNavigationRef, openSessionListDrawer, closeSessionListDrawer, sessionListDrawerFloating, sessionListDrawerMotion, sessionListDrawerPullGesture, queueDrawerNavigation, handleSessionListDrawerClosed };
}
