import { wireAccountRestoredNotice, type AccountRestoredNoticeServices } from './account-restored-notice.js';
import { wireAccountsCompanions, type AccountsCompanionsServices } from './accounts-companions.js';
import { wireAnalytics, type AnalyticsServices } from './analytics.js';
import { wireAutomation, type AutomationServices } from './automation.js';
import { wireCatalogsCredentials, type CatalogsCredentialsServices } from './catalogs-credentials.js';
import { wireCore, type CoreServices } from './core.js';
import { wireDatabaseMaintenance, type DatabaseMaintenanceServices } from './database-maintenance.js';
import { wireDeviceLinkReads, type DeviceLinkReadsServices } from './device-link-reads.js';
import { wireDeviceLinkSettingsObservation, type DeviceLinkSettingsObservationServices } from './device-link-settings-observation.js';
import { wireDevicesOrca, type DevicesOrcaServices } from './devices-orca.js';
import { wireGroupChat, type GroupChatServices } from './group-chat.js';
import { wireImConnections, type ImConnectionsServices } from './im-connections.js';
import { wireImHookReads, type ImHookReadsServices } from './im-hook-reads.js';
import { wireIm, type ImServices } from './im.js';
import { wireLocalAgent, type LocalAgentWiringServices } from './local-agent.js';
import { wirePluginOperations, type PluginOperationsServices } from './plugin-operations.js';
import { wirePluginTaskRecovery, type PluginTaskRecoveryServices } from './plugin-task-recovery.js';
import { wirePlugins, type PluginsServices } from './plugins.js';
import { wirePrivacyConsent, type PrivacyConsentServices } from './privacy-consent.js';
import { wireProviderDirectory, type ProviderDirectoryServices } from './provider-directory.js';
import { wireProviderGroup } from './provider-group.js';
import { wireProviderShare, type ProviderShareServices } from './provider-share.js';
import { wireProfileModels, type ProfileModelsServices } from './profile-models.js';
import { wireRemoteSsh, type RemoteSshServices } from './remote-ssh.js';
import { wireSafeStorage, type SafeStorageServices } from './safe-storage.js';
import { wireSelfHostedRelay } from './self-hosted-relay.js';
import { wireSessionHistoryOps, type SessionHistoryOpsServices } from './session-history-ops.js';
import { wireSessionMutations, type SessionMutationsServices } from './session-mutations.js';
import { wireSessionRecords, type SessionRecordsServices } from './session-records.js';
import { wireSessionShareImport, type SessionShareImportWiringServices } from './session-share-import.js';
import { wireSessions, type SessionsServices } from './sessions.js';
import { wireWave4AccountSafety, type Wave4AccountSafetyServices } from './wave4-account-safety.js';
import { wireWave4BotRecords, type Wave4BotRecordsServices } from './wave4-bot-records.js';
import { wireWave4CloudWindows, type Wave4CloudWindowsServices } from './wave4-cloud-windows.js';
import { wireWave4Credentials, type Wave4CredentialsServices } from './wave4-credentials.js';
import { wireWave4DeviceOps, type Wave4DeviceOpsServices } from './wave4-device-ops.js';
import { wireWave4DeviceTraffic, type Wave4DeviceTrafficServices } from './wave4-device-traffic.js';
import { wireWave4GroupRooms, type Wave4GroupRoomsServices } from './wave4-group-rooms.js';
import { wireWave4ImPairing, type Wave4ImPairingServices } from './wave4-im-pairing.js';
import { wireWave4ImRegional, type Wave4ImRegionalServices } from './wave4-im-regional.js';
import { wireWave4ImSettings, type Wave4ImSettingsServices } from './wave4-im-settings.js';
import { wireWave4Maintenance, type Wave4MaintenanceServices } from './wave4-maintenance.js';
import { wireWave4Market, type Wave4MarketServices } from './wave4-market.js';
import { wireWave4Media, type Wave4MediaServices } from './wave4-media.js';
import { wireWave4ModelProviders, type Wave4ModelProvidersServices } from './wave4-model-providers.js';
import { wireWave4PluginInteraction, type Wave4PluginInteractionServices } from './wave4-plugin-interaction.js';
import { wireWave4PluginLifecycle, type Wave4PluginLifecycleServices } from './wave4-plugin-lifecycle.js';
import { wireWave4SessionRecords, type Wave4SessionRecordsServices } from './wave4-session-records.js';
import { wireWave4SessionTools, type Wave4SessionToolsServices } from './wave4-session-tools.js';
import { wireWave4Ssh, type Wave4SshServices } from './wave4-ssh.js';
import { wireWave4WorkerLifecycle, type Wave4WorkerLifecycleServices } from './wave4-worker-lifecycle.js';
import { wireWorkspaceMaintenance, type WorkspaceMaintenanceServices } from './workspace-maintenance.js';
import { wireWorktrees, type WorktreesServices } from './worktrees.js';
import type { HostAssemblySources } from '../context.js';

type HostWiringServices =
  AutomationServices
  & CoreServices
  & GroupChatServices
  & ImServices
  & LocalAgentWiringServices
  & PluginsServices
  & PrivacyConsentServices
  & ProviderDirectoryServices
  & ProviderShareServices
  & ProfileModelsServices
  & RemoteSshServices
  & SessionsServices
  & WorktreesServices
  & AccountRestoredNoticeServices
  & AccountsCompanionsServices
  & CatalogsCredentialsServices
  & DatabaseMaintenanceServices
  & DeviceLinkReadsServices
  & DeviceLinkSettingsObservationServices
  & DevicesOrcaServices
  & ImConnectionsServices
  & ImHookReadsServices
  & PluginOperationsServices
  & SafeStorageServices
  & SessionHistoryOpsServices
  & SessionMutationsServices
  & PluginTaskRecoveryServices
  & SessionRecordsServices
  & SessionShareImportWiringServices
  & Wave4AccountSafetyServices
  & Wave4BotRecordsServices
  & Wave4CloudWindowsServices
  & Wave4CredentialsServices
  & Wave4DeviceOpsServices
  & Wave4DeviceTrafficServices
  & Wave4GroupRoomsServices
  & Wave4ImPairingServices
  & Wave4ImRegionalServices
  & AnalyticsServices
  & Wave4ImSettingsServices
  & Wave4MaintenanceServices
  & Wave4MarketServices
  & Wave4MediaServices
  & Wave4ModelProvidersServices
  & Wave4PluginInteractionServices
  & Wave4PluginLifecycleServices
  & Wave4SessionRecordsServices
  & Wave4SessionToolsServices
  & Wave4SshServices
  & Wave4WorkerLifecycleServices
  & WorkspaceMaintenanceServices;

export function hostAssemblySources(ports: HostWiringServices): HostAssemblySources {
  return {
    ...wireGroupChat(ports),
    ...wireSessions(ports),
    ...wirePlugins(ports),
    ...wireWorktrees(ports),
    ...wireAutomation(ports),
    ...wireRemoteSsh(ports),
    ...wireIm(ports),
    ...wireProfileModels(ports),
    ...wireCore(ports),
    ...wireAccountRestoredNotice(ports),
    ...wireAccountsCompanions(ports),
    ...wireAnalytics(ports),
    ...wireCatalogsCredentials(ports),
    ...wireDatabaseMaintenance(ports),
    ...wireDeviceLinkReads(ports),
    ...wireDeviceLinkSettingsObservation(ports),
    ...wireDevicesOrca(ports),
    ...wireImConnections(ports),
    ...wireImHookReads(ports),
    ...wireLocalAgent(ports),
    ...wirePluginOperations(ports),
    ...wirePluginTaskRecovery(ports),
    ...wirePrivacyConsent(ports),
    ...wireProviderDirectory(ports),
    ...wireProviderGroup(ports),
    ...wireProviderShare(ports),
    ...wireSafeStorage(ports),
    ...wireSelfHostedRelay(ports),
    ...wireSessionHistoryOps(ports),
    ...wireSessionMutations(ports),
    ...wireSessionRecords(ports),
    ...wireSessionShareImport(ports),
    ...wireWave4AccountSafety(ports),
    ...wireWave4BotRecords(ports),
    ...wireWave4CloudWindows(ports),
    ...wireWave4Credentials(ports),
    ...wireWave4DeviceOps(ports),
    ...wireWave4DeviceTraffic(ports),
    ...wireWave4GroupRooms(ports),
    ...wireWave4ImPairing(ports),
    ...wireWave4ImRegional(ports),
    ...wireWave4ImSettings(ports),
    ...wireWave4Maintenance(ports),
    ...wireWave4Market(ports),
    ...wireWave4Media(ports),
    ...wireWave4ModelProviders(ports),
    ...wireWave4PluginInteraction(ports),
    ...wireWave4PluginLifecycle(ports),
    ...wireWave4SessionRecords(ports),
    ...wireWave4SessionTools(ports),
    ...wireWave4Ssh(ports),
    ...wireWave4WorkerLifecycle(ports),
    ...wireWorkspaceMaintenance(ports),
  };
}
