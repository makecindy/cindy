import type { ReactNode } from "react";
export interface ComposerSheetProps {
  initialSnap?: import('./contextSheetModel').ContextSheetSnap;
  nativeContent?: boolean;
  contentScrolls?: boolean;
  nativeList?: boolean;
  nativeEditMode?: boolean;
  largeOnly?: boolean;
  preventDismiss?: boolean;
  nativeHeader?: ReactNode;
  nativeRoot?: {
    active: boolean;
    header?: ReactNode;
    content: ReactNode;
    initialScrollTargetId?: string;
    scrollResetKey?: string;
    scrollModifiers?: unknown[];
  };
  visible: boolean;
  onClose(): void;
  onClosed?(): void;
  title: string;
  onBack?(): void;
  backDisabled?: boolean;
  backLabel?: string;
  headerTrailing?: ReactNode;
  children: ReactNode;
  aboveContent?: ReactNode;
  aboveContentTitle?: string;
  footer?: ReactNode;
  testID?: string;
  nativeContentModifiers?: unknown[];
  nativeContentOverlay?: ReactNode;
}
export function ComposerSheet(_props: ComposerSheetProps) {
  return null;
}
