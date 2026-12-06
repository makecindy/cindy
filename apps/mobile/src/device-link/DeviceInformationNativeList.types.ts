import type { ReactElement } from 'react';
import type { PeerUpdateEntry } from './peerAppUpdateStore';

export interface DeviceInformationNativeListProps {
  /** 设备图标块(含状态点),由 React Native 绘制。 */
  glyph: ReactElement;
  title: string;
  subtitle: string;
  statusText: string;
  power: { label: string; onBattery: boolean } | null;
  /** 可远程打开时的「远程终端」入口;不可打开时为 null。 */
  onOpenRemoteTerminal?: (() => void) | null;
  /** 可远程打开时的「从其他工具导入」入口;不可打开时为 null。 */
  onImportSessions: (() => void) | null;
  /** 可远程打开时:这台电脑分享出去的供应商(与设置里的「我分享的供应商」同一页,只看这一台),排在「管理」分组的导入之后;不可打开时为 null。 */
  onOpenProviderShares: (() => void) | null;
  /** 远程更新;设备不支持远程更新时为 null。 */
  update: {
    entry: PeerUpdateEntry | undefined;
    feedback: string | null;
    /** 已确认、等待目标电脑接受更新期间为 true。 */
    submitting: boolean;
    onRequestUpdate(): void;
  } | null;
  /** 实时负载仪表(卡片由 React Native 绘制,分组标题与刷新按钮由原生列表提供);不支持时为 null。 */
  liveStatus: {
    content: ReactElement;
    canRefresh: boolean;
    refreshing: boolean;
    onRefresh(): void;
  } | null;
  appVersion: {
    value: string;
    eligible: boolean;
    entry: PeerUpdateEntry | undefined;
    onCheckAgain(): void;
    onRequestUpdate(): void;
  };
  fields: Array<{ key: string; label: string; value: string }>;
  busy: boolean;
  onEditIcon?: () => void;
  onRename(): void;
  onDelete(): void;
  /** 下拉刷新;Promise 在刷新结束后 resolve。 */
  onRefresh(): Promise<void>;
}
