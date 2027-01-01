import { SETUP_TRANSFER_CHANNEL } from '@cindy/device-link';
import { SKILLHUB_LOCAL_STATE_CHANGED } from '@cindy/maker-shared/host-channel-contract';
import { builtInSkillDescriptors } from '../../../desktop/src/main/maker-host/built-in-skills.js';
import { runWithManagedSkillsRequestScope } from '../../../desktop/src/main/maker-host/managedSkillsCore.js';
import { importLocalSkill, inspectLocalSkill } from '../../../desktop/src/main/skillhub/importLocalSkill.js';
import { setCindySkillEnabled } from '../../../desktop/src/main/skillhub/activationPreferences.js';
import { getSkillInstallLockOwner, tryAcquireSkillInstallLock } from '../../../desktop/src/main/skillhub/installLock.js';
import { scanAllSkills, type Skill } from '../../../desktop/src/main/skillhub/scanner.js';
import { joinSharedSkillPreparation } from '../../../desktop/src/main/skillhub/sharedSkillPreparation.js';
import { getAppDataDir, getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createSetupMigrationService } from '../../../desktop/src/main/setup-migration/service.js';
import type { SetupSettingsGroup } from '../../../desktop/src/main/setup-migration/settingsGroups.js';
import {
  setupLocalSkillImporter, setupLocalSkillState, setupScannedSkills, setupSkillScanOptions,
  setupSkillEnabledSetter, setupSkillLookup, setupTransferClient, setupTransferNegotiator,
  type SetupPreviewSkill, type TargetSkillFact,
} from '../../../desktop/src/main/setup-migration/setupLocalSkillPortsCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { setupMigrationStateStore } from '../agent/m10/deviceSetupMigration.js';
import { runSetupHostExecution } from '../agent/wave4/setupHostExecutionCore.js';
import {
  createSetupPluginWriter, setupGhostFacts, setupPluginCatalog, type SetupPluginCatalogPorts, type SetupPluginPorts,
} from '../agent/wave4/setupPluginsCore.js';
import { createSetupSecretWriter, setupSecretFacts, type SetupSecretPorts } from '../agent/wave4/setupSecretsCore.js';
import { createSetupSshHostWriter, type SetupSshHostPorts } from '../agent/wave4/setupSshHostsCore.js';
import { SETUP_HOST_EXECUTION_VERSION } from '../../../desktop/src/main/setup-migration/setupWindowHandoffCore.js';
import { createSetupMarketSkillInstall, type SetupSkillNetwork } from '../agent/wave4/setupSkillInstallCore.js';
import {
  hostSetupProfileSettingsGroups, hostSetupSettingsGroups, hostSetupV8SettingsGroups, type SetupOwnerExecution, type SetupProfileServices,
} from './setup-settings-groups.js';
import { hostSetupSkillNetwork } from './setup-skill-network.js';
import type { SetupHostExecutor, SetupLink } from '../agent/wave4/setupMigrationCore.js';
import type { SharedWiringServices } from './wiring/services.js';

type HostSkillSources = Pick<SharedWiringServices, 'account' | 'accountUser' | 'skillhubMarketFetch'> & SetupProfileServices;

export function hostSetupExecutionSources(s: HostSkillSources, skills: {
  maker(): Parameters<typeof scanAllSkills>[1] | null | undefined;
  managedRoots(): readonly string[];
  prepare?(): Promise<void> | undefined;
}, network: SetupSkillNetwork = hostSetupSkillNetwork(s.skillhubMarketFetch)): SetupHostExecutionSources {
  async function scanSkills() {
    const maker = skills.maker() ?? unsupported();
    await joinSharedSkillPreparation(skills.prepare && (async () => { await skills.prepare?.(); }), 'setup-migration');
    const scanned = await runWithManagedSkillsRequestScope(() => scanAllSkills(setupSkillScanOptions(), maker, skills.managedRoots(),
      builtInSkillDescriptors(getUserDataDir(), getAppDataDir())), { passiveListing: true });
    return setupScannedSkills(scanned, 'Host');
  }
  return {
    platform: process.platform,
    network,
    settingsGroups: (ports, source, writer) => [...hostSetupSettingsGroups(s, ports, source, writer),
      ...hostSetupProfileSettingsGroups(s.profileDir, s.hostLog), ...hostSetupV8SettingsGroups(s, s.hostLog, ports, writer)],
    userDataDir: getUserDataDir,
    setSkillEnabled: setCindySkillEnabled,
    scanSkills,
    previewSkills: setupLocalSkillState(scanSkills),
    identity: () => ({
      userId: s.account.authenticated ? s.accountUser?.id ?? null : null,
      dataOwnerId: s.taskWriteAdmission.readOwnerStamp().dataOwnerId,
    }),
    changed() {
      s.eventHub.publish({ type: 'plugin_push', channel: SKILLHUB_LOCAL_STATE_CHANGED, payload: {},
        ownerStamp: s.taskWriteAdmission.readOwnerStamp() });
    },
  };
}

export interface SetupHostTransferPorts {
  plugins: SetupPluginPorts & SetupPluginCatalogPorts & { setupMissing(instanceKey: string): string[] | null };
  secrets: SetupSecretPorts & { providerIds(): Promise<Iterable<string>>; mcpIds(): Promise<Iterable<string>> };
  ssh: SetupSshHostPorts;
}

export interface SetupHostExecutionSources {
  transfer?(source: Parameters<SetupHostExecutor>[1], admission: () => void): SetupHostTransferPorts | null;
  platform: string;
  userDataDir(): string;
  scanSkills(): Promise<readonly Skill[]>;
  previewSkills(wanted: readonly SetupPreviewSkill[]): Promise<ReadonlyMap<string, TargetSkillFact>>;
  network?: SetupSkillNetwork;
  settingsGroups(ports: Parameters<SetupHostExecutor>[0], source: Parameters<SetupHostExecutor>[1], writer: () => void): readonly SetupSettingsGroup[];
  ownerSettingsGroups?(execution: SetupOwnerExecution): readonly SetupSettingsGroup[];
  setSkillEnabled: typeof setCindySkillEnabled;
  identity(): { userId: string | null; dataOwnerId: string | null };
  changed(): void;
}

function unsupported(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Only a single local Skill can move to this service');
}

function transferCall(link: SetupLink, peer: string, admission: () => void, setupWindow?: AbortSignal) {
  return async (target: string, request: unknown) => {
    if (target !== peer) unsupported();
    admission();
    let sent: ReturnType<SetupLink['captureRemoteAgentAccess']> | undefined;
    const reply = await link.invokeRemoteWorker(peer, SETUP_TRANSFER_CHANNEL, [request], () => {
      admission();
      sent = link.captureRemoteAgentAccess(peer, true);
    }, true, setupWindow);
    admission();
    (sent ?? unsupported()).assertDeliveryCurrent();
    return reply;
  };
}

export function createSetupHostExecution(sources: SetupHostExecutionSources): SetupHostExecutor {
  const findSkill = setupSkillLookup(sources.scanSkills, getSkillInstallLockOwner);
  const setSkillEnabled = setupSkillEnabledSetter({
    acquire: name => tryAcquireSkillInstallLock(name, 'market-uninstall'),
    setEnabled: sources.setSkillEnabled,
    changed: sources.changed,
  });
  return (ports, source) => {
    const transfer = sources.transfer?.(source, ports.admission) ?? null;
    return runSetupHostExecution({
    ...ports, findSkill,
    maxVersion: transfer ? SETUP_HOST_EXECUTION_VERSION : 6,
    service(writer) {
      const { link, peer, owner } = source;
      const check = () => { ports.admission(); writer(); };
      const plugins = transfer && createSetupPluginWriter(transfer.plugins, check);
      const secrets = transfer && createSetupSecretWriter(transfer.secrets, check);
      const facts = transfer && setupSecretFacts(transfer.secrets, check);
      const ssh = transfer && createSetupSshHostWriter(transfer.ssh, check);
      const ids = (read?: () => Promise<Iterable<string>>) => async () => {
        check();
        const value = new Set(read ? await read() : []);
        check();
        return value;
      };
      const store = setupMigrationStateStore(ports.root);
      const ownerKey = () => {
        ports.admission();
        return owner;
      };
      return createSetupMigrationService({
        platform: sources.platform, now: Date.now, ownerKey, executionRoot: () => ports.root, executionWriter: writer,
        listDevices: unsupported, invokeRemote: unsupported,
        targetGhosts: () => transfer ? (check(), setupGhostFacts(transfer.plugins.roster())) : [],
        catalog: async items => transfer ? setupPluginCatalog(transfer.plugins, items, check) : new Map(),
        marketNames: plugins ? () => plugins.marketNames() : async () => new Set(), localSkills: setupLocalSkillState(() => sources.scanSkills()),
        mcpIds: ids(transfer?.secrets.mcpIds), providerIds: ids(transfer?.secrets.providerIds), builtinTools: async () => new Map(),
        access: () => ({ remoteControlEnabled: false, keepAwake: false }), builtinKeys: facts ? facts.builtinKeys : () => new Set(),
        ...(facts ? { pluginSecretsComplete: facts.pluginSecretsComplete } : {}),
        sshHostIds: ssh ? () => ssh.sshHostIds() : async () => new Set(), settingsGroups: [...sources.settingsGroups(ports, source, writer),
          ...sources.ownerSettingsGroups?.({ root: ports.root, owner, admission: ports.admission, writer }) ?? []],
        readState: () => store.readStrict(), writeState: unsupported,
        updateState: (edit, check, publishLocked) => store.updateAtomic(({ value }) => edit(value), {
          assertWritable: () => { ports.admission(); writer(); check(); }, preserveDefaults: true, publishLocked,
        }),
        checklistItemDone: () => null, looksNew: unsupported, legacyMigrated: () => false,
        source: {
          platform: sources.platform, now: Date.now, settingsGroups: [], readRendererPrefs: unsupported,
          readPlugins: unsupported, pluginSetupReady: unsupported, readMarketSources: unsupported, readSkills: unsupported,
          readMcpServers: unsupported, readProviders: unsupported, isUserProvider: unsupported,
          readBuiltinToolOverrides: unsupported, readAccess: unsupported, readHints: unsupported, readSshHosts: unsupported,
        },
        transfer: deviceId => {
          const callTransfer = transferCall(link, peer, ports.admission, source.grant.registration.signal);
          return {
          negotiateTransfer: setupTransferNegotiator(deviceId, callTransfer),
          transfer: setupTransferClient(deviceId, callTransfer),
          importLocalSkill: setupLocalSkillImporter({
            identity: sources.identity, inspect: inspectLocalSkill, changed: sources.changed,
            install: params => importLocalSkill({ userDataDir: sources.userDataDir,
              getCurrentDataOwnerId: () => sources.identity().dataOwnerId,
              getCurrentUserId: () => sources.identity().userId }, params),
          }),
          setSkillEnabled,
          ...(secrets ?? {
            createProvider: unsupported, createMcpServer: unsupported, hasBuiltinKey: unsupported,
            storeBuiltinKey: unsupported, pluginInstanceKey: unsupported, storePluginSecrets: unsupported,
          }),
          generateSshKey: ssh ? () => ssh.generateSshKey() : unsupported,
          addSshHost: ssh ? (host, identityFile) => ssh.addSshHost(host, identityFile) : unsupported,
        };
        },
        apply: {
          ...(plugins ?? {
            marketNames: unsupported, addMarketSource: unsupported, pluginDetail: unsupported, installPlugin: unsupported,
            findGhost: () => null, setPluginEnabled: unsupported,
          }),
          setSkillEnabled,
          installSkill: sources.network ? createSetupMarketSkillInstall({
            network: sources.network, userDataDir: sources.userDataDir, identity: sources.identity,
            admission: ports.admission, changed: sources.changed,
          }) : unsupported,
          pluginSetupMissing: transfer ? instanceKey => { check(); return transfer.plugins.setupMissing(instanceKey); } : unsupported,
          findSkill,
        },
      });
    },
    });
  };
}
