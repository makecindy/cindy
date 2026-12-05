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
  /** 双击标题:直接打开重命名;不可重命名时不传。 */
  onTitleDoubleTap?: () => void;
  tags?: import('@cindy/maker-shared').TaskTag[];
  title: string;
  projectIcon?: import('react').ReactNode;
  /** 绑定自动化或由自动化创建时显示可点击入口，跳转对应设备的自动化页面。 */
  automation?: SessionHeaderAutomationEntry;
  /** @deprecated 顶栏不再展示置顶图钉（对齐桌面 #15103）。 */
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
  /** 只保留「更多」(协同 Worker 任务不提供远程桌面 / 文件入口)。 */
  detailsOnly?: boolean;
  /**
   * 第二个位置:电脑侧边栏里第一个手机能打开的入口(如本任务的模拟器)。缺省时为文件,
   * 文件此时仍在「更多」的「打开」分区里。
   */
  screen?: { label: string; onPress(): void };
}

// Only rendered by the iOS branch; keep SwiftUI imports out of Android/web bundles.
export function SessionHeaderNativeBack(_props: SessionHeaderNativeBackProps) {
  return null;
}
export function SessionHeaderNativeActions(
  _props: SessionHeaderNativeActionsProps,
) {
  return null;
}
