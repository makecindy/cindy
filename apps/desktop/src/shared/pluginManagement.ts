import type { InstalledGhost } from './ghost';
import type { GhostInstallConsentRequest } from './ghostInstallConsent';
import type { PluginMarketSnapshot } from './pluginMarket';

export const AGENT_PLUGIN_OPERATION_TIMEOUT_MS = 5 * 60_000;

export interface PluginUninstallIdentity {
  ghost_id: string;
  instance_id: string;
  /** Missing for an installation with unconfirmed namespace; null is confirmed public. */
  namespace?: string | null;
}

export interface PluginUninstallConfirmation extends PluginUninstallIdentity {
  installed_version: string;
}

export interface PluginManagementProject {
  /** Host-owned identity, never a controller filesystem path. */
  id: string;
  name: string;
  /** Read-only target path for the existing scope picker; never a mutation credential. */
  path?: string;
}
export interface PluginManagementProjectState {
  projectId: string;
  revision: string;
  /** Physical plugin instance keys disabled in this project. Global enable remains authoritative. */
  disabled: string[];
}
/** Additive plugins resource capability. Contains declarations, never saved credentials. */
export interface PluginManagementSnapshot {
  version: 1;
  ghosts: InstalledGhost[];
  market: PluginMarketSnapshot;
  /** Absent on older Hosts. Empty means project management is supported with no recent projects. */
  projects?: PluginManagementProject[];
  /** The Host can resolve a directory chosen through the existing remote folder browser. */
  projectBrowse?: true;
  hostPreferences?: true;
  settingsPage?: true;
  /** Older targets omitted this field while supporting file installation. */
  installFile?: boolean;
  /** Host accepts a surface enum in market install requests. */
  installSource?: true;
  /** The Host can install an authenticated immutable local-package share. */
  localShares?: true;
  uiCapabilityApproval?: true;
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
