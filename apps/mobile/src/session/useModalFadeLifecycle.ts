import { useCallback, useEffect, useRef, useState } from 'react';
import { Animated, Easing } from 'react-native';
import { motionEasing } from '@/theme/tokens';

const EASE_IN = Easing.bezier(...motionEasing.out);
const EASE_OUT = Easing.bezier(...motionEasing.in);

export interface ModalFadeLifecycleOptions {
  inMs: number;
  outMs: number;
  onClosed?: () => void;
}

export interface ModalFadeLifecycle {
  mounted: boolean;
  progress: Animated.Value;
  onShowStartIn: () => void;
}

export function useModalFadeLifecycle(
  visible: boolean,
  { inMs, outMs, onClosed }: ModalFadeLifecycleOptions,
): ModalFadeLifecycle {
  const [mounted, setMounted] = useState(visible);
  const progress = useRef(new Animated.Value(visible ? 1 : 0)).current;
  const shownRef = useRef(false);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const mountedRef = useRef(mounted);
  mountedRef.current = mounted;

  const startIn = useCallback(() => {
    Animated.timing(progress, {
      duration: inMs,
      easing: EASE_IN,
      toValue: 1,
      useNativeDriver: true,
    }).start();
  }, [inMs, progress]);

  const onShowStartIn = useCallback(() => {
    shownRef.current = true;
    if (visibleRef.current) startIn();
  }, [startIn]);

  useEffect(() => {
    if (visible) {
      setMounted(true);
      if (shownRef.current) startIn();
    } else {
      if (!mountedRef.current) return;
      Animated.timing(progress, {
        duration: outMs,
        easing: EASE_OUT,
        toValue: 0,
        useNativeDriver: true,
      }).start(({ finished }) => {
        if (finished && !visibleRef.current) setMounted(false);
      });
    }
  }, [visible, progress, outMs, startIn]);

  const onClosedRef = useRef(onClosed);
  onClosedRef.current = onClosed;
  const wasMountedRef = useRef(mounted);
  useEffect(() => {
    const wasMounted = wasMountedRef.current;
    wasMountedRef.current = mounted;
    if (wasMounted && !mounted) {
      shownRef.current = false;
      onClosedRef.current?.();
    }
  }, [mounted]);

  return { mounted, progress, onShowStartIn };
}
