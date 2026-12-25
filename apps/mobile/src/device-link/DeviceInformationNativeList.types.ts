import type { ReactElement } from 'react';
import type { MobilePeerUpdatePolicy, MobilePeerUpdatePolicyPatch, PeerUpdateEntry } from './peerAppUpdateStore';

export interface DeviceInformationNativeListProps {
  glyph: ReactElement;
  title: string;
  subtitle: string;
  statusText: string;
  power: { label: string; onBattery: boolean } | null;
  remoteControl?: ReactElement | null;
  remoteControlFooter?: string | null;
  powerActions?: ReactElement | null;
  powerActionsTitle?: string;
  powerActionsFooter?: string | null;
  powerActionsPlacement?: 'top' | 'bottom';
  onOpenRemoteTerminal?: (() => void) | null;
  onImportSessions: (() => void) | null;
  onOpenProviderShares: (() => void) | null;
  onOpenMcpServers?: (() => void) | null;
  update: {
    entry: PeerUpdateEntry | undefined;
    feedback: string | null;
    submitting: boolean;
    blocked: string | null;
    onCheckAgain?(): void;
    policy?: MobilePeerUpdatePolicy;
    onSavePolicy(patch: MobilePeerUpdatePolicyPatch): Promise<boolean>;
    onRequestUpdate(): void;
  } | null;
  agentNetUpgrade?: ReactElement | null;
  liveStatus: ReactElement | null;
  appVersion: {
    value: string;
    eligible: boolean;
    entry: PeerUpdateEntry | undefined;
    onRequestUpdate(): void;
  };
  fields: Array<{ key: string; label: string; value: string }>;
  busy: boolean;
  onEditIcon?: () => void;
  onRename(): void;
  onDelete(): void;
  onRefresh(): Promise<void>;
}
