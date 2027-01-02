import { useCallback, useState, type ReactElement } from 'react';
import { GestureDetector } from '@/platform/gestureHandler';
import { useHasActiveNativeModal } from './nativeModalPresentation';
import { useSessionListDrawerOpenGesture } from './SessionListDrawer';
import type { useConversationTaskDrawer } from './useConversationTaskDrawer';

export function ConversationTaskDrawerGesture({ options, children }: {
  options: ReturnType<typeof useConversationTaskDrawer>['drawerGestureOptions'];
  children: ReactElement;
}) {
  const { enabled, overlayMounted, canStart, onOpen, onSettle, ...gestureOptions } = options;
  const nativeModalActive = useHasActiveNativeModal();
  const [pulling, setPulling] = useState(false);
  if (pulling && !overlayMounted) setPulling(false);
  const beginPull = useCallback(() => {
    if (onOpen()) setPulling(true);
  }, [onOpen]);
  const settlePull = useCallback((opened: boolean) => {
    setPulling(false);
    onSettle(opened);
  }, [onSettle]);
  const gesture = useSessionListDrawerOpenGesture({
    ...gestureOptions,
    overlayMounted,
    enabled: enabled && !nativeModalActive && (canStart || pulling),
    onOpen: beginPull,
    onSettle: settlePull,
  });
  return <GestureDetector gesture={gesture}>{children}</GestureDetector>;
}
