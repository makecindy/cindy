import { useContext, useEffect, useLayoutEffect, useReducer, useRef, useState, type RefObject } from 'react';
import {
  AccessibilityInfo,
  Keyboard,
  LayoutAnimation,
  Platform,
  useWindowDimensions,
  type KeyboardEvent,
  type KeyboardMetrics,
} from 'react-native';
import type { LoginKeyboardRect } from '@/auth/loginKeyboardAvoidance';
import { subscribeAppForegroundState } from '@/platform/appForegroundState';
import { GeometryContext } from '@/platform/geometryContext';
import {
  fallbackKeyboardHeight,
  hasRememberedKeyboardHeight,
  iosKeyboardOverlap,
  isForeignKeyboardEvent,
  isImplausibleIPhoneKeyboardFrame,
  isOffscreenOrEmptyKeyboardFrame,
  loadDockedKeyboardHeights,
  rememberDockedKeyboard,
  subscribeDockedKeyboardHeights,
} from '@/session/keyboardOverlap';
import { getCachedReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { mobileDebugLog } from '@/debug/mobileDebugLog';

export interface MobileKeyboardState {
  height: number;
  visible: boolean;
  transition: RefObject<{ event: KeyboardEvent; startedAt: number } | null>;
}

export function useMobileKeyboardState(enabled = true): MobileKeyboardState {
  const adaptive = useContext(GeometryContext);
  const windowDimensions = useWindowDimensions();
  const viewport = {
    width: adaptive?.width ?? windowDimensions.width,
    height: adaptive?.height ?? windowDimensions.height,
  };
  const windowOverlap = adaptive?.keyboardOverlap;
  const windowOverlapRef = useRef(windowOverlap);
  windowOverlapRef.current = windowOverlap;
  const viewportRef = useRef({ width: viewport.width, height: viewport.height, changedAt: 0 });
  if (viewportRef.current.width !== viewport.width || viewportRef.current.height !== viewport.height) {
    viewportRef.current = { width: viewport.width, height: viewport.height, changedAt: Date.now() };
  }
  const [, refreshHeights] = useReducer((count: number) => count + 1, 0);
  const [state, setState] = useState(() => readKeyboardSnapshot(enabled));
  const snapshot = useRef(state);
  const transition = useRef<MobileKeyboardState['transition']['current']>(null);

  useLayoutEffect(() => {
    transition.current = null;
    if (!enabled) return;
    loadDockedKeyboardHeights();
    const current = readKeyboardSnapshot(true);
    if (snapshot.current.shown !== current.shown || !sameKeyboardFrame(snapshot.current.frame, current.frame)) {
      setState(current);
    }
    snapshot.current = current;
    let disposed = false;
    let shown = current.shown;
    let hiding = false;
    let latestEvent: KeyboardEvent | null = null;
    const publish = (event: KeyboardEvent, frame: KeyboardMetrics | null) => {
      if (disposed || latestEvent !== event) return;
      const previous = snapshot.current;
      if (previous.shown === shown && sameKeyboardFrame(previous.frame, frame)) return;
      mobileDebugLog('debug', 'keyboard', 'frame received', { shown, durationMs: event.duration, easing: event.easing, frame: event.endCoordinates });
      if (frame && Platform.OS === 'ios') {
        const size = viewportRef.current;
        if (isImplausibleIPhoneKeyboardFrame(frame, size)) {
          mobileDebugLog('info', 'keyboard', 'implausible frame replaced', {
            frame,
            viewport: { width: size.width, height: size.height },
            fallbackHeight: fallbackKeyboardHeight(size),
            remembered: hasRememberedKeyboardHeight(size),
          });
        } else if (Date.now() - size.changedAt >= ROTATION_SETTLE_MS) {
          rememberDockedKeyboard(frame, size);
        }
      }
      const next = { shown, frame };
      snapshot.current = next;
      transition.current = { event, startedAt: Date.now() };
      if (Platform.OS === 'ios') {
        if (getCachedReduceMotionEnabled() === false && event.duration > 0) {
          Keyboard.scheduleLayoutAnimation(event);
        } else {
          LayoutAnimation.configureNext({ duration: 0, update: { duration: 0, type: 'linear' } });
        }
      }
      setState(next);
    };
    const update = (event: KeyboardEvent) => {
      latestEvent = event;
      if (Platform.OS === 'ios' && shown && event.endCoordinates.screenY === 0) {
        void AccessibilityInfo.prefersCrossFadeTransitions()
          .then((crossFade) => publish(event, crossFade ? null : event.endCoordinates))
          .catch(() => publish(event, event.endCoordinates));
      } else {
        publish(event, shown ? event.endCoordinates : null);
      }
    };
    const subscriptions = [
      Keyboard.addListener(
        Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
        (event) => {
          if (isForeignKeyboardEvent(event)) return;
          hiding = false;
          shown = true;
          update(event);
        },
      ),
      Keyboard.addListener(
        Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
        (event) => {
          if (isForeignKeyboardEvent(event)) return;
          hiding = Platform.OS === 'ios';
          shown = false;
          update(event);
        },
      ),
    ];
    if (Platform.OS === 'ios') {
      subscriptions.push(Keyboard.addListener('keyboardWillChangeFrame', (event) => {
        if (isForeignKeyboardEvent(event)) return;
        if (shown) update(event);
      }));
      subscriptions.push(
        Keyboard.addListener('keyboardDidShow', (event) => {
          if (isForeignKeyboardEvent(event) || hiding) return;
          if (isOffscreenOrEmptyKeyboardFrame(event.endCoordinates, viewportRef.current, windowOverlapRef.current)) {
            shown = false;
            update({ ...event, duration: 0 });
            return;
          }
          shown = true;
          update({ ...event, duration: 0 });
        }),
        Keyboard.addListener('keyboardDidHide', (event) => {
          if (isForeignKeyboardEvent(event)) return;
          hiding = false;
          shown = false;
          update({ ...event, duration: 0 });
        }),
        Keyboard.addListener('keyboardDidChangeFrame', (event) => {
          if (isForeignKeyboardEvent(event)) return;
          if (shown) update({ ...event, duration: 0 });
        }),
      );
      const initialFrame = Keyboard.metrics();
      if (shown && initialFrame?.screenY === 0) {
        update({ duration: 0, easing: 'keyboard', endCoordinates: initialFrame });
      }
    }
    const appStateSubscription = Platform.OS === 'ios'
      ? subscribeAppForegroundState((nextState) => {
        if (nextState !== 'active' || disposed || Keyboard.isVisible()) return;
        hiding = false;
        if (!shown) return;
        shown = false;
        const next = { shown: false, frame: null };
        snapshot.current = next;
        setState(next);
      })
      : undefined;
    const unsubscribeHeights = subscribeDockedKeyboardHeights(refreshHeights);
    return () => {
      disposed = true;
      appStateSubscription?.remove();
      unsubscribeHeights();
      for (const subscription of subscriptions) subscription.remove();
    };
  }, [enabled]);

  const frame = enabled && state.shown ? state.frame : null;
  const height = !frame ? 0 : Platform.OS === 'ios'
    ? iosKeyboardOverlap(frame, viewport, windowOverlap)
    : Math.max(0, frame.height);
  return { height, visible: height > 0, transition };
}

function readKeyboardSnapshot(enabled: boolean) {
  if (!enabled || Platform.OS === 'web') return { shown: false, frame: null };
  const frame = Keyboard.metrics() ?? null;
  return {
    shown: Keyboard.isVisible(),
    frame: Platform.OS === 'ios' && frame?.screenY === 0 ? null : frame,
  };
}

function sameKeyboardFrame(a: KeyboardMetrics | null, b: KeyboardMetrics | null): boolean {
  return a === b || (a !== null && b !== null
    && a.screenX === b.screenX && a.screenY === b.screenY
    && a.width === b.width && a.height === b.height);
}

const ROTATION_SETTLE_MS = 1000;

export interface LoginKeyboardRectState {
  visible: boolean;
  rect: LoginKeyboardRect | null;
}

export function useLoginKeyboardRect(): LoginKeyboardRectState {
  const [state, setState] = useState<LoginKeyboardRectState>({
    visible: false,
    rect: null,
  });

  useEffect(() => {
    const toRect = (event: KeyboardEvent): LoginKeyboardRect | null => {
      const end = event.endCoordinates;
      if (!end) return null;
      return { x: end.screenX, y: end.screenY, width: end.width, height: end.height };
    };
    const subscriptions = [
      Keyboard.addListener(
        Platform.OS === 'ios' ? 'keyboardWillShow' : 'keyboardDidShow',
        (event) => setState({ visible: true, rect: toRect(event) }),
      ),
      Keyboard.addListener(
        Platform.OS === 'ios' ? 'keyboardWillHide' : 'keyboardDidHide',
        () => setState({ visible: false, rect: null }),
      ),
    ];
    if (Platform.OS === 'ios') {
      subscriptions.push(
        Keyboard.addListener('keyboardWillChangeFrame', (event) => {
          setState((prev) =>
            prev.visible ? { visible: true, rect: toRect(event) } : prev,
          );
        }),
      );
    }
    return () => {
      for (const subscription of subscriptions) subscription.remove();
    };
  }, []);

  return state;
}
