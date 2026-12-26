import type { ReactNode } from 'react';
import { Platform, View, type LayoutChangeEvent } from 'react-native';

export function ComposerBackdropStart({ children, onLayout }: {
  children: ReactNode;
  onLayout(event: LayoutChangeEvent): void;
}) {
  const recommendationNeedsBackdrop = Platform.OS === 'ios';
  const start = <View onLayout={onLayout} pointerEvents="none" testID="session.composerInputTop" />;
  return (
    <>
      {recommendationNeedsBackdrop ? start : null}
      {children}
      {recommendationNeedsBackdrop ? null : start}
    </>
  );
}
