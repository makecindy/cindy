import { useRef } from 'react';
import { LayoutAnimation, Platform, UIManager } from 'react-native';
import { useReduceMotionEnabled } from '@/hooks/useReduceMotion';
import { motionDuration } from '@/theme/tokens';
import type { MobileKeyboardState } from '@/session/useMobileKeyboardState';
import { isNativeModalMountInFlight } from '@/session/nativeModalPresentation';

if (Platform.OS === 'android' && UIManager.setLayoutAnimationEnabledExperimental) {
  UIManager.setLayoutAnimationEnabledExperimental(true);
}

export function useComposerCardTransition(
  cardActive: boolean,
  keyboard: MobileKeyboardState,
  sheetOpen = false,
  headerVisible = false,
): void {
  const reduceMotion = useReduceMotionEnabled();
  const transition = keyboard.transition.current;
  const prevRef = useRef({ cardActive, transition, sheetOpen, headerVisible });
  const previous = prevRef.current;
  prevRef.current = { cardActive, transition, sheetOpen, headerVisible };
  const sheetOwnsTransition = previous.sheetOpen !== sheetOpen || isNativeModalMountInFlight();
  const keyboardOwnsTransition = Platform.OS === 'ios' && (
    previous.transition !== transition
    || (transition !== null && Date.now() - transition.startedAt < transition.event.duration)
  );
  if ((previous.cardActive !== cardActive || previous.headerVisible !== headerVisible) && !keyboardOwnsTransition && !sheetOwnsTransition && reduceMotion === false) {
    LayoutAnimation.configureNext({
      create: { property: 'opacity', type: 'easeInEaseOut' },
      delete: { property: 'opacity', type: 'easeInEaseOut' },
      duration: motionDuration.base,
      update: { type: 'easeInEaseOut' },
    });
  }
}
