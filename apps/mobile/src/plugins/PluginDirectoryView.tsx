import type {
  HostedRemoteCollectionItem,
  RemoteResourceHostTarget,
} from "@/device-link/remoteResources";
import type { PluginMarketModel } from "./usePluginMarket";
import type { PluginNoticeProps } from "./PluginNotice";

export interface PluginDirectoryViewProps {
  targets: readonly RemoteResourceHostTarget[];
  deviceId: string;
  onDeviceChange(value: string): void;
  query: string;
  items: HostedRemoteCollectionItem[];
  selectedKey?: string;
  loading: boolean;
  error: boolean;
  errorMessage: string;
  retryable: boolean;
  isOnline(row: HostedRemoteCollectionItem): boolean;
  onRefresh(): Promise<void>;
  onOpen(row: HostedRemoteCollectionItem): void;
  onDetail(row: HostedRemoteCollectionItem): void;
  onConnectComputer(): void;
  segment: PluginDirectorySegment;
  onSegmentChange(value: PluginDirectorySegment): void;
  market: PluginMarketModel;
  pageNotice?: PluginNoticeProps;
}
export type PluginDirectorySegment = "installed" | "market";

export function PluginDirectoryView(_props: PluginDirectoryViewProps) {
  return null;
}
