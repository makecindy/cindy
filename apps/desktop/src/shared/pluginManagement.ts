import type { PluginAccountReconnect } from '@cindy/device-link';
import type { InstalledGhost } from './ghost';
import type { GhostInstallConsentRequest } from './ghostInstallConsent';
import type { PluginMarketSnapshot } from './pluginMarket';

export const AGENT_PLUGIN_OPERATION_TIMEOUT_MS = 5 * 60_000;

export interface PluginUninstallIdentity {
  ghost_id: string;
  instance_id: string;
  namespace?: string | null;
}

export interface PluginUninstallConfirmation extends PluginUninstallIdentity {
  installed_version: string;
}

export interface PluginManagementProject {
  id: string;
  name: string;
  path?: string;
}
export interface PluginManagementProjectState {
  projectId: string;
  revision: string;
  disabled: string[];
}
export interface RemoteInstalledGhost extends InstalledGhost {
  accountReconnect?: PluginAccountReconnect;
}

export interface PluginManagementSnapshot {
  version: 1;
  ghosts: RemoteInstalledGhost[];
  market: PluginMarketSnapshot;
  projects?: PluginManagementProject[];
  projectBrowse?: true;
  hostPreferences?: true;
  settingsPage?: true;
  installFile?: boolean;
  installSource?: true;
  localShares?: true;
  uiCapabilityApproval?: true;
  composerPetConsent?: true;
  sessionBadgeConsent?: true;
  communityPublication?: true;
}
export interface PluginManagementReceipt {
  operationId: string;
  phase: 'running' | 'confirmation' | 'succeeded' | 'cancelled' | 'failed';
  consent?: GhostInstallConsentRequest;
  writeConfirmationId?: string;
  uninstallTarget?: PluginUninstallConfirmation;
  errorCode?: string;
  value?: Record<string, unknown>;
}

export type RemotePluginPublicationStatus =
  | { stage: 'pending' | 'submitted' }
  | { stage: 'failed'; errorCode: string };
