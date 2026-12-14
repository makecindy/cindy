import type { SessionActionStripAction } from "./sessionOverview";

export interface SessionHeaderNativeBackProps {
  label: string;
  onPress(): void;
}

export interface SessionHeaderAutomationEntry {
  label: string;
  onPress(): void;
}

export interface SessionHeaderNativeTitleProps {
  onTagsPress?: () => void;
  onTitleDoubleTap?: () => void;
  tags?: import('@cindy/maker-shared').TaskTag[];
  title: string;
  projectIcon?: import('react').ReactNode;
  automation?: SessionHeaderAutomationEntry;
  pinned?: boolean;
  syncing: boolean;
  syncingImmediately: boolean;
  notice: string | null;
}

export function SessionHeaderNativeTitle(_props: SessionHeaderNativeTitleProps) {
  return null;
}

export interface SessionHeaderNativeBlurProps {
  height: number;
  edge?: 'top' | 'bottom';
  inset?: number;
  fadeInside?: number;
  horizontalOutsets?: { left: number; right: number };
}

export function SessionHeaderNativeBlur(_props: SessionHeaderNativeBlurProps) {
  return null;
}

export interface SessionHeaderNativeActionsProps {
  available: boolean;
  desktopLabel: string;
  filesLabel: string;
  moreLabel: string;
  files: Pick<SessionActionStripAction, 'disabled' | 'disabledReason'> | undefined;
  onDetails(): void;
  onDesktop(): void;
  onAction(id: SessionActionStripAction["id"]): void;
  detailsOnly?: boolean;
  screen?: { label: string; onPress(): void };
}

export function SessionHeaderNativeBack(_props: SessionHeaderNativeBackProps) {
  return null;
}
export function SessionHeaderNativeActions(
  _props: SessionHeaderNativeActionsProps,
) {
  return null;
}
