import type { ReactElement } from 'react';
import type { PeerUpdateEntry } from './peerAppUpdateStore';

export interface DeviceInformationNativeListProps {
  glyph: ReactElement;
  title: string;
  subtitle: string;
  statusText: string;
  power: { label: string; onBattery: boolean } | null;
  onOpenRemoteTerminal?: (() => void) | null;
  onImportSessions: (() => void) | null;
  onOpenProviderShares: (() => void) | null;
  onOpenMcpServers?: (() => void) | null;
  update: {
    entry: PeerUpdateEntry | undefined;
    feedback: string | null;
    submitting: boolean;
    onRequestUpdate(): void;
  } | null;
  agentNetUpgrade?: ReactElement | null;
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
  onRefresh(): Promise<void>;
}
