import type { SetupWriter } from './setupExecutionCore.js';
import { installSetupWindow } from './setupWindowCore.js';
import { createSetupApplyFence } from './setupApplyWriterCore.js';
import { createFileCallerCapture } from '../cindy-files/localFileActionsCore.js';
import { createSetupMigrationActions } from './setupMigrationActionsCore.js';
import { projectSkillList } from '../skillhub/customizationScanHost';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os, { hostname as osHostname } from 'node:os';
import path from 'node:path';

import { BrowserWindow, ipcMain, type WebContents } from 'electron';
import type { Maker } from '@cindy/maker-core';
import {
  SETUP_SNAPSHOT_CHANNEL,
  SETUP_TRANSFER_BUILTIN_KEY_IDS,
  SETUP_TRANSFER_CHANNEL,
  SETUP_TRANSFER_SKILL_MAX_BYTES,
  type SetupSecretBundle,
  type SetupSnapshotPlugin,
  type SetupSnapshotRequest,
  type SetupSnapshotSkill,
  type SetupTransferRequest,
  type SetupTransferSecretsRequest,
} from '@cindy/device-link';
import { isByokProviderId, isOrganizationManagedProvider } from '@cindy/model-providers';

import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { evaluateGhostInstallConsent } from '../../shared/ghostInstallConsent.js';
import { isManagedSidecarProviderId } from '../../shared/localModelRuntime.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';
import { PROVIDER_SECRET_IDS, type ProviderSecretId } from '../../shared/providerSecrets.js';
import {
  SETUP_MIGRATION_IPC,
  type SetupMigrationChecklistItem,
  type SetupMigrationDismissRequest,
  type SetupMigrationReloadResume,
} from '../../shared/setupMigration.js';
import {
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
  onAppSessionInvalidated,
} from '../appSessionState.js';
import {
  createWindowGhostInstallConsentPrompt,
  getGhostManager,
  getGhostSetupAssessment,
  getPluginSessionInstallationKey,
  hasAllGhostUserSecretsForSetup,
  readGhostUserSecretsForSetup,
  hasGhostUserSecretsForSetup,
  setGhostEnabledForUser,
  storeGhostUserSecretsForSetup,
} from '../cindy-brain/index.js';
import { remoteBackgroundInvoke } from '../device-link/index.js';
import { getInstanceConfig } from '../instance-runtime/config.js';
import { setSetupSnapshotRemoteHandler, setSetupTransferRemoteHandler } from '../device-link/dispatch.desktop.js';
import { defaultDeps as deviceDirectoryDeps, handleListDevices } from '../device-link/ipc.js';
import { readDeviceLinkSettings } from '../device-link/settings-store.desktop.js';
import { readConfiguredOfficialImChannelsForSetup } from '../hook-control/ipc.js';
import { ownerScopedImSecrets } from '../im/ownerScopedStorage.js';
import { listBotImConnections } from '../im/shared/botImConnectionStore.js';
import { createLogger } from '../logger.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getDesktopProviderService } from '../maker-host/createDesktopProviderService.js';
import { listCustomMcpNamesForSetup, listCustomMcpServers } from '../maker-host/custom-mcp-store.desktop.js';
import { hydrateCustomProviderHeaders } from '../maker-host/custom-provider-header-secrets.js';
import { listCustomProviders } from '../maker-host/custom-provider-store.js';
import { hasGenericOAuthLogin } from '../maker-host/generic-oauth.desktop.js';
import { hasGrokOAuthLogin } from '../maker-host/grok-oauth-login.desktop.js';
import { createCustomMcpServerForSetup } from '../maker-ipc/mcpHandlers.js';
import { createCustomProviderFromMain } from '../maker-ipc/providerHandlers.js';
import { getPluginRegistry } from '../maker-host/index.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import type { BuiltInSkillDescriptor } from '../maker-host/built-in-skills.js';
import { getPluginMarketService } from '../plugin-market/service.js';
import { getRemoteSshPool, getRemoteSshPoolHydrated } from '../remote-ssh/index.js';
import { generateNewKey } from '../remote-ssh/ssh-keys.js';
import {
  addAndCheckSetupSshHost,
  authorizeSetupSshKey,
  listSetupSshHosts,
  localSshHostIds,
} from '../remote-ssh/setupMigrationSsh.js';
import {
  getProviderSecretStore,
  providerSecretSavedForSetup,
  readCustomMcpToken,
  readCustomProviderKey,
} from '../secrets/providerSecretStore.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { setCindySkillEnabled } from '../skillhub/activationPreferences.js';
import { computeFolderHash } from '../skillhub/folderHash.js';
import { currentLocalSkillImportIdentity, importLocalSkill, inspectLocalSkill } from '../skillhub/importLocalSkill.desktop.js';
import * as skillInstallService from '../skillhub/installService.desktop.js';
import { getSkillInstallLockOwner, tryAcquireSkillInstallLock } from '../skillhub/installLock.js';
import { scanAllSkills, type Skill } from '../skillhub/scanner.js';
import { joinSharedSkillPreparation } from '../skillhub/sharedSkillPreparation.js';
import { pack as packSkillZip } from '../skillhub/zipPacker.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { registerSetupMigrationRendererHost } from './rendererPrefsHost.js';
import {
  createSetupMigrationService,
  type PersistedSetupMigrationState,
  type SetupDeviceFact,
} from './service.js';
import { SETUP_SETTINGS_GROUPS } from './settingsGroups.js';
import { pluginItemKey, type TargetCatalogFact, type TargetGhostFact } from './plan.js';
import type { SourceProviderFact } from './snapshot.js';
import { createSetupTransferSource, negotiateSetupTransfer, requestSetupTransfer } from './transfer.js';
import { confirmSetupTransfer } from './transferPrompt.js';
import { BUILTIN_SECRET_NAMES } from '../../shared/setupMigration.js';

const log = createLogger('setup-migration');

export interface RegisterSetupMigrationOptions {
  hostClient?: boolean;
  setHostPluginEnabled?: ReturnType<typeof import('./apply.js').hostSetupPluginEnable>;
  getMaker(): Maker;
  getManagedSkillRoots(): readonly string[];
  getBuiltInSkills(): readonly BuiltInSkillDescriptor[];
  prepareSharedSkills?(): Promise<void>;
  getMainWindow(): BrowserWindow | null;
  getLegacyMigrated(): boolean;
}

const IM_CHANNEL_SECRETS: ReadonlyArray<[string, string]> = [
  ['telegram', 'telegram-bot-token'],
  ['feishu', 'feishu_bot_app_id'],
  ['wecom', 'wecom-bot-id'],
  ['dingtalk', 'dingtalk-bot-app-key'],
  ['discord', 'discord-bot-token'],
];
const CUSTOM_PROVIDER_AGENTS = ['claude-code', 'codex', 'pi'] as const;

const EMPTY_STATE: PersistedSetupMigrationState = { lastRun: null, suggestionDismissed: false };

function normalizeState(raw: unknown): PersistedSetupMigrationState {
  if (!raw || typeof raw !== 'object') return { ...EMPTY_STATE };
  const value = raw as Record<string, unknown>;
  const lastRunRaw = value.lastRun as Record<string, unknown> | null | undefined;
  let lastRun: PersistedSetupMigrationState['lastRun'] = null;
  if (lastRunRaw && typeof lastRunRaw === 'object') {
    const checklist = Array.isArray(lastRunRaw.checklist)
      ? (lastRunRaw.checklist as unknown[]).flatMap((item): SetupMigrationChecklistItem[] => {
          if (!item || typeof item !== 'object') return [];
          const entry = item as Record<string, unknown>;
          if (typeof entry.id !== 'string' || typeof entry.kind !== 'string') return [];
          return [
            {
              id: entry.id.slice(0, 512),
              kind: entry.kind as SetupMigrationChecklistItem['kind'],
              label: typeof entry.label === 'string' ? entry.label.slice(0, 200) : '',
              ...(typeof entry.ref === 'string' ? { ref: entry.ref.slice(0, 512) } : {}),
              ...(Array.isArray(entry.details)
                ? { details: entry.details.filter((d): d is string => typeof d === 'string').slice(0, 8) }
                : {}),
              ...(entry.done === true ? { done: true } : {}),
              ...(entry.kind === 'mcp-token' && entry.mcpCredentialsCopied === true
                ? { mcpCredentialsCopied: true as const } : {}),
              ...(entry.kind === 'provider-connection' && entry.providerConnectionCopied === true
                ? { providerConnectionCopied: true as const } : {}),
              ...(entry.kind === 'ssh-host' && entry.sshAddedUnverified === true
                ? { sshAddedUnverified: true as const } : {}),
            },
          ];
        }).slice(0, 200)
      : [];
    lastRun = {
      ...(typeof lastRunRaw.sourceDeviceId === 'string' && lastRunRaw.sourceDeviceId.length > 0 && lastRunRaw.sourceDeviceId.length <= 512
        ? { sourceDeviceId: lastRunRaw.sourceDeviceId }
        : {}),
      sourceName: typeof lastRunRaw.sourceName === 'string' ? lastRunRaw.sourceName.slice(0, 200) : '',
      finishedAt: typeof lastRunRaw.finishedAt === 'number' ? lastRunRaw.finishedAt : 0,
      checklist,
      ...(typeof lastRunRaw.applyReceipt === 'string' && /^[a-f0-9-]{36}$/.test(lastRunRaw.applyReceipt)
        ? { applyReceipt: lastRunRaw.applyReceipt } : {}),
    };
  }
  return {
    lastRun,
    suggestionDismissed: value.suggestionDismissed === true,
    ...(value.pendingMigrationOffer === true ? { pendingMigrationOffer: true } : {}),
  };
}

const stateFile = createOverrideSettingsFile<PersistedSetupMigrationState>({
  filePath: () => ownerScopedUserDataPath('setup-migration-state.json'),
  defaults: EMPTY_STATE,
  normalize: normalizeState,
  log: desktopMakerLogger.child('setup-migration-state'),
  label: 'setup-migration',
  scopeKey: activeOwnerScopeKey,
  maxBytes: 256 * 1024,
});

function ownerKey(): string | null {
  if (isAppSessionBoundaryPending() || !getActiveAppSession().dataOwnerId) return null;
  return activeOwnerScopeKey();
}

function listGhosts(): InstalledGhost[] {
  return isAppSessionBoundaryPending() ? [] : getGhostManager().list();
}

function ghostFact(ghost: InstalledGhost): TargetGhostFact {
  return {
    ghostId: ghost.manifest.id,
    namespace: ghost.namespace,
    instanceKey: installedGhostStoragePart(ghost),
    enabled: ghost.enabled,
    builtin: ghost.builtin === true,
  };
}

function findGhost(ghostId: string, namespace: string | null): InstalledGhost | null {
  const sameId = listGhosts().filter((ghost) => ghost.manifest.id === ghostId);
  return (
    sameId.find((ghost) => ghost.namespace !== undefined && (ghost.namespace ?? null) === namespace) ??
    (sameId.length === 1 && sameId[0].namespace === undefined ? sameId[0] : null)
  );
}

export function projectSetupGhostRef(ghost: InstalledGhost, sessionInstallationKey?: string) {
  let pluginId = ghost.publishingSource?.kind === 'public-market' ? ghost.publishingSource.pluginId : undefined;
  if (
    !pluginId &&
    (ghost.installationSource?.kind === 'third-party' ||
      ghost.installationSource?.kind === 'organization' ||
      ghost.installationSource?.kind === 'market') &&
    sessionInstallationKey
  ) {
    try {
      const parsed = JSON.parse(sessionInstallationKey) as unknown;
      if (
        Array.isArray(parsed) &&
        (parsed[0] === 'market' || parsed[0] === 'market-installation') &&
        typeof parsed[2] === 'string' &&
        parsed[2].length > 0
      ) {
        pluginId = parsed[2];
      }
    } catch {
    }
  }
  return {
    instanceKey: installedGhostStoragePart(ghost),
    enabled: ghost.enabled,
    version: ghost.manifest.version,
    pluginId,
    approval: ghostInstallApprovalToken(ghost.approval),
  };
}

function ghostRef(ghost: InstalledGhost) {
  return projectSetupGhostRef(
    ghost,
    ghost.publishingSource?.kind === 'public-market' ? undefined : getPluginSessionInstallationKey(ghost),
  );
}

function isUserProvider(id: string): boolean {
  if (isByokProviderId(id) || isManagedSidecarProviderId(id)) return false;
  return !getActiveCatalog().providers.some(
    (provider) => provider.id === id && isOrganizationManagedProvider(provider),
  );
}

function pluginSetupMissing(instanceKey: string): string[] | null {
  const assessment = getGhostSetupAssessment(instanceKey);
  if (assessment.state === 'ready') return null;
  const labels = assessment.groups.flatMap((group) =>
    group.items.some((item) => item.state === 'satisfied')
      ? []
      : group.items.filter((item) => item.state !== 'satisfied').map((item) => item.label),
  );
  return [...new Set(labels)];
}

async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await fn(items[index]);
      }
    }),
  );
  return out;
}

function broadcastSkillsChanged(): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send('skillhub:local-state-changed');
    } catch {
    }
  }
}

function sshPublicKeyFingerprint(line: string): string | null {
  const blob = line.split(' ')[1];
  if (!blob) return null;
  return `SHA256:${createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '')}`;
}

function setupSshKeyComment(): string {
  const host = osHostname().replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 100) || 'computer';
  return `cindy-setup@${host}`;
}

async function listConnectedBuiltinOAuthProviders(): Promise<Array<{ id: string; name: string }>> {
  try {
    const providers = await getDesktopProviderService().listProviders({ allowSideEffects: false });
    return providers
      .filter(
        (provider) =>
          provider.source === 'builtin' &&
          provider.id !== 'xd' &&
          provider.auth?.method === 'oauth' &&
          provider.connected,
      )
      .map((provider) => ({ id: provider.id, name: provider.name }));
  } catch {
    return [];
  }
}

function configuredImChannels(): string[] {
  const channels = new Set<string>();
  for (const [channel, key] of IM_CHANNEL_SECRETS) {
    if (ownerScopedImSecrets.readResult?.(key).kind === 'value') channels.add(channel);
  }
  try {
    for (const connection of listBotImConnections()) {
      if (connection.channel) channels.add(connection.channel);
    }
  } catch {
  }
  try {
    for (const channel of readConfiguredOfficialImChannelsForSetup()) {
      channels.add(channel);
    }
  } catch {
  }
  return [...channels];
}

async function collectSetupSecrets(request: SetupTransferSecretsRequest): Promise<SetupSecretBundle> {
  const bundle: SetupSecretBundle = { providers: [], mcpServers: [], builtinKeys: [], plugins: [] };
  if (request.providers.length > 0) {
    const wanted = new Set(request.providers);
    for (const config of await listCustomProviders()) {
      if (!wanted.has(config.id) || !isUserProvider(config.id)) continue;
      if (config.auth && config.auth.method !== 'apiKey' && config.auth.method !== 'none') continue;
      const keys: Record<string, string> = {};
      for (const agent of CUSTOM_PROVIDER_AGENTS) {
        const key = readCustomProviderKey(config.id, agent);
        if (key) keys[agent] = key;
      }
      const full = JSON.parse(JSON.stringify(hydrateCustomProviderHeaders(config))) as Record<string, unknown>;
      for (const runtime of Object.values((full.runtimes as Record<string, Record<string, unknown>> | undefined) ?? {})) {
        if (runtime?.headersState === 'unknown') delete runtime.headers;
        delete runtime?.headersState;
      }
      bundle.providers.push({ id: config.id, config: full, keys });
    }
  }
  if (request.mcpServers.length > 0) {
    const wanted = new Set(request.mcpServers);
    for (const server of await listCustomMcpServers()) {
      if (!wanted.has(server.id)) continue;
      bundle.mcpServers.push({
        id: server.id,
        url: server.url,
        headers: { ...server.headers },
        token: readCustomMcpToken(server.id),
      });
    }
  }
  const secretStore = getProviderSecretStore();
  for (const id of request.builtinKeys) {
    if (!SETUP_TRANSFER_BUILTIN_KEY_IDS.includes(id)) continue;
    const value = secretStore.get(id as ProviderSecretId);
    if (value) bundle.builtinKeys.push({ id, value });
  }
  for (const ref of request.plugins) {
    const ghost = findGhost(ref.ghostId, ref.namespace);
    if (!ghost) continue;
    const secrets = readGhostUserSecretsForSetup(installedGhostStoragePart(ghost));
    if (Object.keys(secrets).length > 0) bundle.plugins.push({ ...ref, secrets });
  }
  return bundle;
}

async function describeSetupSecrets(request: SetupTransferSecretsRequest): Promise<string[]> {
  const names: string[] = [];
  if (request.providers.length > 0) {
    const wanted = new Set(request.providers);
    for (const config of await listCustomProviders()) {
      if (!wanted.has(config.id) || !isUserProvider(config.id)) continue;
      if (config.auth && config.auth.method !== 'apiKey' && config.auth.method !== 'none') continue;
      names.push(config.name);
    }
  }
  if (request.mcpServers.length > 0) {
    for (const server of await listCustomMcpNamesForSetup(request.mcpServers)) names.push(server.name);
  }
  for (const id of request.builtinKeys) {
    if (SETUP_TRANSFER_BUILTIN_KEY_IDS.includes(id) && providerSecretSavedForSetup(id as ProviderSecretId)) {
      names.push(BUILTIN_SECRET_NAMES[id] ?? id);
    }
  }
  for (const ref of request.plugins) {
    const ghost = findGhost(ref.ghostId, ref.namespace);
    if (ghost && hasGhostUserSecretsForSetup(installedGhostStoragePart(ghost))) {
      names.push(ghost.manifest.name);
    }
  }
  return names;
}

function readReloadResume(raw: unknown): SetupMigrationReloadResume | null {
  if (!raw || typeof raw !== 'object' || !('action' in raw)) return null;
  const isItemId = (id: unknown): id is string => typeof id === 'string' && id.length > 0 && id.length <= 1024;
  const record = raw as Record<string, unknown>;
  switch (raw.action) {
    case 'guide':
      return {
        action: 'guide',
        manual: record.manual === true,
        migration: record.migration === true,
        legacyMigrated: record.legacyMigrated === true,
        hasOtherDesktops: record.hasOtherDesktops === true,
      };
    case 'open-item':
      return isItemId(record.itemId) ? { action: 'open-item', itemId: record.itemId } : null;
    case 'walkthrough':
      return Array.isArray(record.itemIds) && record.itemIds.length <= 200 && record.itemIds.every(isItemId)
        ? { action: 'walkthrough', itemIds: record.itemIds }
        : null;
    case 'checklist-banner':
      return { action: 'checklist-banner' };
    default:
      return null;
  }
}

export function registerSetupMigration(options: RegisterSetupMigrationOptions): void {
  const rendererHost = registerSetupMigrationRendererHost();
  const resumeByWindow = new WeakMap<WebContents, {
    generation: number;
    expiresAt: number;
    resume: SetupMigrationReloadResume;
  }>();
  const market = () => getPluginMarketService();

  const globalSkills = async (requireUnique?: string): Promise<Skill[]> => {
    await joinSharedSkillPreparation(options.prepareSharedSkills, 'setup-migration');
    const result = await scanAllSkills(
      { projects: [] },
      options.getMaker(),
      options.getManagedSkillRoots(),
      options.getBuiltInSkills(),
      projectSkillList,
    );
    const byName = new Map<string, Skill>();
    for (const skill of result.skills) {
      if (skill.scope !== 'global' || skill.kind !== 'skill' || skill.builtIn || skill.managedByPlugin) continue;
      const name = skill.registrySkillName ?? skill.name;
      if (requireUnique === name && byName.has(name)) throw new Error('Ambiguous migration target');
      if (!byName.has(name)) byName.set(name, skill);
    }
    return [...byName.values()];
  };

  const setSkillEnabled = async (absolutePath: string, enabled: boolean, writer?: SetupWriter): Promise<void> => {
    const name = absolutePath.split(/[\\/]/).filter(Boolean).pop() ?? absolutePath;
    const release = tryAcquireSkillInstallLock(name, 'market-uninstall');
    if (!release) throw Object.assign(new Error('Skill busy'), { code: 'SKILL_BUSY' });
    try {
      await setCindySkillEnabled(absolutePath, enabled, () => {
        writer?.assertCurrent();
        return true;
      }, [], writer?.publishLocked);
    } finally {
      release();
    }
    broadcastSkillsChanged();
  };

  const createChecklistDoneChecker = () => {
    let ghosts: ReturnType<typeof listGhosts> | null = null;
    let skillNamesPromise: Promise<Set<string>> | null = null;
    let marketSourceNamesPromise: Promise<Set<string>> | null = null;
    let builtinToolsPromise: ReturnType<ReturnType<typeof getPluginRegistry>['listPlugins']> | null = null;
    let connectedBuiltinOAuthPromise: Promise<Set<string>> | null = null;
    let imChannels: Set<string> | null = null;
    let deviceLinkSettings: ReturnType<typeof readDeviceLinkSettings> | null = null;

    const getGhosts = () => (ghosts ??= listGhosts());
    const getSkillNames = () =>
      (skillNamesPromise ??= globalSkills().then(
        (skills) => new Set(skills.map((skill) => skill.registrySkillName ?? skill.name)),
      ));
    const getMarketSourceNames = () =>
      (marketSourceNamesPromise ??= market()
        .listSources()
        .then((sources) => new Set(sources.map((source) => source.name))));
    const getBuiltinTools = () => (builtinToolsPromise ??= getPluginRegistry().listPlugins(undefined, true));
    const getConnectedBuiltinOAuthIds = () =>
      (connectedBuiltinOAuthPromise ??= listConnectedBuiltinOAuthProviders().then(
        (providers) => new Set(providers.map((provider) => provider.id)),
      ));
    const getImChannels = () => (imChannels ??= new Set(configuredImChannels()));
    const getDeviceLinkSettings = () => (deviceLinkSettings ??= readDeviceLinkSettings());

    return (item: SetupMigrationChecklistItem): boolean | null | Promise<boolean | null> => {
      switch (item.kind) {
        case 'plugin-setup': {
          if (!item.ref || !getGhosts().some((ghost) => installedGhostStoragePart(ghost) === item.ref)) {
            return null;
          }
          return pluginSetupMissing(item.ref) === null;
        }
        case 'plugin-manual':
          return item.ref ? getGhosts().some((ghost) => ghost.manifest.id === item.ref) : null;
        case 'market-source':
          return item.label ? getMarketSourceNames().then((names) => names.has(item.label)) : null;
        case 'skill-manual': {
          const targetName = item.ref ?? item.label;
          return targetName ? getSkillNames().then((names) => names.has(targetName)) : null;
        }
        case 'provider-key':
          return item.ref
            ? CUSTOM_PROVIDER_AGENTS.some((agent) => readCustomProviderKey(item.ref!, agent) !== null)
            : null;
        case 'provider-connection':
          return item.providerConnectionCopied === true ? true : null;
        case 'provider-sign-in':
          if (!item.ref) return null;
          if (hasGenericOAuthLogin(item.ref)) return true;
          if (item.ref === 'xai' && hasGrokOAuthLogin(item.ref)) return true;
          return getConnectedBuiltinOAuthIds().then((ids) => (ids.has(item.ref!) ? true : null));
        case 'mcp-token':
          return item.mcpCredentialsCopied === true;
        case 'builtin-key':
          return item.ref && (PROVIDER_SECRET_IDS as readonly string[]).includes(item.ref)
            ? getProviderSecretStore().has(item.ref as ProviderSecretId)
            : null;
        case 'im-channel':
          return item.ref ? getImChannels().has(item.ref) : null;
        case 'remote-desktop':
          return getDeviceLinkSettings().remoteDesktopEnabled === true;
        case 'computer-use': {
          const toolId = item.ref ?? 'computer';
          return getBuiltinTools().then((items) => items.find((tool) => tool.id === toolId)?.effectiveEnabled === true);
        }
        case 'android-automation': {
          const toolId = item.ref ?? 'android';
          return getBuiltinTools().then((items) => items.find((tool) => tool.id === toolId)?.effectiveEnabled === true);
        }
        case 'ssh-host': {
          if (!item.ref) return null;
          const host = getRemoteSshPool().get(item.ref);
          if (!host) return null;
          return item.sshAddedUnverified === true ? host.getStatus() === 'ready' : true;
        }
        default:
          return null;
      }
    };
  };

  const applyFence = createSetupApplyFence(() => ownerScopedUserDataPath());
  const service = createSetupMigrationService({
    platform: process.platform,
    now: () => Date.now(),
    ownerKey,
    listDevices: async () => {
      const { devices } = await handleListDevices(deviceDirectoryDeps());
      return devices.map(
        (device): SetupDeviceFact => ({
          deviceId: device.deviceId,
          name: device.name,
          platform: device.platform ?? '',
          online: device.online,
          remoteControlEnabled: device.remoteControlEnabled,
          controlEnabled: device.controlEnabled,
          isSelf: device.isSelf,
          lastSeenAt: device.lastSeenAt,
        }),
      );
    },
    invokeRemote: async (deviceId: string, request: SetupSnapshotRequest) => {
      const reply = await remoteBackgroundInvoke(deviceId, SETUP_SNAPSHOT_CHANNEL, [request]);
      if (reply.ok) return reply.result;
      throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
    },
    targetGhosts: () => listGhosts().map(ghostFact),
    catalog: async (plugins: SetupSnapshotPlugin[]) => {
      const out = new Map<string, TargetCatalogFact>();
      const ids = [...new Set(plugins.map(plugin => plugin.ghostId))];
      const visible = new Set<string>();
      for (let offset = 0; offset < ids.length; offset += 100) {
        const snapshot = await market().lookup(ids.slice(offset, offset + 100));
        for (const item of snapshot.items) visible.add(item.pluginId);
      }
      const wanted = plugins.filter(
        (plugin) => plugin.pluginId && visible.has(plugin.pluginId) && !findGhost(plugin.ghostId, plugin.namespace),
      );
      await mapLimit(wanted, 4, async (plugin) => {
        try {
          const detail = await market().detail(plugin.pluginId!);
          out.set(plugin.pluginId!, {
            pluginId: plugin.pluginId!,
            releaseId: detail.releaseId,
            version: detail.version,
            consent: evaluateGhostInstallConsent(null, detail.manifest),
          });
        } catch (error) {
          log.warn('setup plugin detail unavailable', {
            ghostId: plugin.ghostId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
      return out;
    },
    marketNames: async () => new Set((await market().listSources()).map((source) => source.name)),
    localSkills: async () =>
      new Map(
        (await globalSkills()).map((skill) => [
          skill.registrySkillName ?? skill.name,
          { enabled: skill.cindyEnabled !== false },
        ]),
      ),
    mcpIds: async () => new Set((await listCustomMcpServers()).map((server) => server.id)),
    providerIds: async () => new Set((await listCustomProviders()).map((provider) => provider.id)),
    builtinTools: async () => {
      const items = await getPluginRegistry().listPlugins(undefined, true);
      return new Map(
        items
          .filter((item) => !item.essential)
          .map((item) => [
            item.id,
            {
              enabled: item.effectiveEnabled,
              userSet: item.userOverride !== undefined || item.globalOverride !== undefined,
            },
          ]),
      );
    },
    access: () => {
      const settings = readDeviceLinkSettings();
      return { remoteControlEnabled: settings.remoteControlEnabled, keepAwake: settings.keepAwake };
    },
    builtinKeys: () => {
      const secretStore = getProviderSecretStore();
      return new Set(PROVIDER_SECRET_IDS.filter((id) => secretStore.has(id)));
    },
    pluginSecretsComplete: () => {
      const complete = new Set<string>();
      for (const ghost of listGhosts()) {
        if (hasAllGhostUserSecretsForSetup(installedGhostStoragePart(ghost))) {
          complete.add(pluginItemKey({ ghostId: ghost.manifest.id, namespace: ghost.namespace ?? null }));
        }
      }
      return complete;
    },
    sshHostIds: localSshHostIds,
    connectedBuiltinOAuthIds: async () => new Set((await listConnectedBuiltinOAuthProviders()).map((p) => p.id)),
    transfer: (deviceId) => {
      const importIdentity = currentLocalSkillImportIdentity();
      const assertImportIdentity = () => {
        const current = currentLocalSkillImportIdentity();
        if (current.userId !== importIdentity.userId || current.dataOwnerId !== importIdentity.dataOwnerId) {
          throw Object.assign(new Error('The signed-in account changed'), { code: 'SETUP_PLAN_EXPIRED' });
        }
      };
      const invokeTransfer = async (target: string, request: SetupTransferRequest) => {
        const reply = await remoteBackgroundInvoke(target, SETUP_TRANSFER_CHANNEL, [request]);
        if (reply.ok) return reply.result;
        throw Object.assign(new Error(reply.error.message), { code: reply.error.code });
      };
      return {
        negotiateTransfer: (input) =>
          negotiateSetupTransfer({ invoke: invokeTransfer }, { deviceId, ...input }),
        transfer: (input) =>
          requestSetupTransfer(
            {
              invoke: invokeTransfer,
              randomId: () => randomUUID(),
            },
            { deviceId, ...input },
          ),
        createProvider: async (config, keys) => ((await createCustomProviderFromMain(config, keys)).ok ? 'done' : 'skipped'),
        createMcpServer: (config, token) => createCustomMcpServerForSetup(config, token),
        hasBuiltinKey: (id) => getProviderSecretStore().has(id as ProviderSecretId),
        storeBuiltinKey: (id, value) => getProviderSecretStore().set(id as ProviderSecretId, value),
        pluginInstanceKey: (ghostId, namespace) => {
          const ghost = findGhost(ghostId, namespace);
          return ghost ? installedGhostStoragePart(ghost) : null;
        },
        storePluginSecrets: storeGhostUserSecretsForSetup,
        generateSshKey: async () => {
          const key = await generateNewKey({ name: 'cindy', comment: setupSshKeyComment() });
          return { privateKeyPath: key.privateKeyPath, publicKey: key.pubkeyContent };
        },
        addSshHost: addAndCheckSetupSshHost,
        importLocalSkill: async (expectedName, archive, assertCurrent, writer) => {
          const owner = {
            ...importIdentity,
            beforePublish: writer?.check,
            assertCurrent: () => {
              writer?.assertCurrent();
              assertCurrent();
              assertImportIdentity();
            },
          };
          const tempDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'cindy-setup-skill-'));
          try {
            const safeFileName = `${expectedName.replace(/[^A-Za-z0-9._-]/g, '_')}.zip`;
            const zipPath = path.join(tempDir, safeFileName);
            await fs.promises.writeFile(zipPath, archive);
            const inspected = await inspectLocalSkill({ filePath: zipPath });
            if (!inspected.success) {
              throw Object.assign(new Error(inspected.errorCode), { code: `SKILL_${inspected.errorCode}` });
            }
            if (inspected.name !== expectedName) {
              throw Object.assign(new Error('SKILL_INVALID_NAME'), { code: 'SKILL_INVALID_NAME' });
            }
            owner.assertCurrent();
            const imported = await importLocalSkill({ filePath: zipPath, force: false, owner });
            if (!imported.success) {
              throw Object.assign(new Error(imported.errorCode), { code: `SKILL_${imported.errorCode}` });
            }
            broadcastSkillsChanged();
            const folderHash = (await computeFolderHash(imported.absolutePath).catch(() => null)) || null;
            return { absolutePath: imported.absolutePath, version: imported.version, folderHash };
          } finally {
            await fs.promises.rm(tempDir, { recursive: true, force: true }).catch(() => {});
          }
        },
        setSkillEnabled,
      };
    },
    settingsGroups: SETUP_SETTINGS_GROUPS,
    hostClient: options.hostClient,
    executionRoot: () => ownerScopedUserDataPath(),
    executionWriter: () => applyFence.assertWriter(),
    apply: {
      marketNames: async () => new Set((await market().listSources()).map((source) => source.name)),
      addMarketSource: async (source) => {
        await market().addSource({
          source: source.url,
          ...(source.ref ? { ref: source.ref } : {}),
          sparsePaths: source.sparsePaths,
        });
      },
      pluginDetail: async (pluginId) => {
        const detail = await market().detail(pluginId);
        return { releaseId: detail.releaseId, manifest: detail.manifest };
      },
      installPlugin: async (pluginId, installOptions, prompt, writer) => {
        const result = await market().install(
          pluginId,
          { ...installOptions, allowSourceReplacement: false },
          { consent: { prompt, initiator: 'user' }, installSource: 'migration_restore',
            assertCurrent: writer?.assertCurrent, assertScope: writer?.assertCurrent },
        );
        if (result.deferred) throw new Error('Migration requires installation readback');
        return ghostRef(result.ghost);
      },
      findGhost: (ghostId, namespace) => {
        const ghost = findGhost(ghostId, namespace);
        return ghost ? ghostRef(ghost) : null;
      },
      setPluginEnabled: async (ghost, enabled) => {
        if (options.hostClient) {
          if (!options.setHostPluginEnabled) throw new Error('HOST_NOT_READY');
          return options.setHostPluginEnabled(ghost, enabled);
        }
        await setGhostEnabledForUser(ghost.instanceKey, enabled, ghost.approval);
      },
      installSkill: async (name, catalogScope, writer) => {
        const result = await skillInstallService.install(
          { name, ...(catalogScope ? { catalogScope } : {}) },
          () => {},
          writer && {
            current() {
              try { writer.assertCurrent(); return true; } catch { return false; }
            },
            async beforeCommit() {
              try { await writer.check(); return true; } catch { return false; }
            },
          },
        );
        if (!result.success) {
          throw Object.assign(new Error(result.errorCode), { code: `SKILL_${result.errorCode}` });
        }
        broadcastSkillsChanged();
        const folderHash = (await computeFolderHash(result.absolutePath).catch(() => null)) || null;
        return { absolutePath: result.absolutePath, version: result.version, folderHash };
      },
      setSkillEnabled,
      findSkill: async (name) => {
        if (getSkillInstallLockOwner(name)) throw new Error('Skill busy');
        const skill = (await globalSkills(name)).find(
          (candidate) => (candidate.registrySkillName ?? candidate.name) === name,
        );
        if (getSkillInstallLockOwner(name)) throw new Error('Skill busy');
        if (!skill) return null;
        const folderHash =
          skill.registryEntry?.folderHash ||
          (await computeFolderHash(skill.absolutePath).catch(() => null)) ||
          null;
        return {
          absolutePath: skill.absolutePath,
          enabled: skill.cindyEnabled !== false,
          version: skill.registryEntry?.version ?? null,
          catalogScope: skill.registryEntry?.catalogScope ?? null,
          folderHash,
        };
      },
      pluginSetupMissing,
    },
    readState: () => {
      stateFile.invalidateIfChanged();
      return stateFile.read();
    },
    updateState: (edit, check, publishLocked) => stateFile.updateAtomic(({ value }) => edit(value),
      { preserveDefaults: true, assertWritable: check, publishLocked }),
    writeState: (next) => stateFile.writePatchAtomic(next, { preserveDefaults: true }),
    checklistItemDone: (item) => createChecklistDoneChecker()(item),
    createChecklistDoneChecker,
    legacyMigrated: () => options.getLegacyMigrated(),
    looksNew: async () => {
      if (getInstanceConfig() !== null) return false;
      const ghosts = listGhosts().filter((ghost) => ghost.builtin !== true);
      if (ghosts.length > 0) {
        const snapshot = await market().snapshot({ discoveryOnly: true });
        if (snapshot.unavailableReason === null) {
          const defaults = new Set(
            snapshot.items.filter((item) => item.defaultInstall).map((item) => item.ghostId),
          );
          if (ghosts.some((ghost) => !defaults.has(ghost.manifest.id))) return false;
        } else {
          const knownNonDefaults = new Set(
            snapshot.items.filter((item) => !item.defaultInstall).map((item) => item.ghostId),
          );
          if (ghosts.some((ghost) => ghost.namespace === 'local' || knownNonDefaults.has(ghost.manifest.id))) {
            return false;
          }
        }
      }
      if ((await listCustomProviders()).some((provider) => isUserProvider(provider.id))) return false;
      return (await listCustomMcpServers()).length === 0;
    },
    source: {
      platform: process.platform,
      now: () => Date.now(),
      settingsGroups: SETUP_SETTINGS_GROUPS,
      readRendererPrefs: () => rendererHost.read(),
      readPlugins: async () => {
        const snapshot = await market().snapshot({ discoveryOnly: true });
        const catalogUnavailable = snapshot.unavailableReason !== null;
        const installedServerRecords = catalogUnavailable
          ? await market().installedServerMarketRecords().catch((error: unknown) => {
            log.warn('setup plugin install records unavailable', {
              error: error instanceof Error ? error.message : String(error),
            });
            return [];
          })
          : [];
        return {
          catalogUnavailable,
          installedServerRecords,
          ghosts: listGhosts().map((ghost) => ({
            ...ghostFact(ghost),
            name: ghost.manifest.name,
            version: ghost.manifest.version,
          })),
          market: snapshot.items.map((item) => ({
            pluginId: item.pluginId,
            ghostId: item.ghostId,
            ...(item.namespace !== undefined ? { namespace: item.namespace } : {}),
            installed: item.installState === 'installed' || item.installState === 'update-available',
            sourceType: item.sourceType,
            sourceMarketName: item.sourceMarketName,
            defaultInstall: item.defaultInstall,
          })),
        };
      },
      pluginSetupReady: (instanceKey) => getGhostSetupAssessment(instanceKey).state === 'ready',
      pluginHasUserSecrets: hasGhostUserSecretsForSetup,
      readMarketSources: async () =>
        (await market().listSources()).map((summary) => ({ name: summary.name, source: summary.source })),
      readSkills: async (): Promise<SetupSnapshotSkill[]> =>
        (await globalSkills()).map((skill) => ({
          name: skill.registrySkillName ?? skill.name,
          version: skill.registryEntry?.version ?? null,
          catalogScope: skill.registryEntry?.catalogScope ?? null,
          origin: skill.registryEntry?.origin ?? null,
          enabled: skill.cindyEnabled !== false,
        })),
      readMcpServers: async () =>
        (await listCustomMcpServers()).map((server) => ({
          ...server,
          hasToken: readCustomMcpToken(server.id) !== null,
        })),
      readProviders: async () =>
        (await listCustomProviders()).map((config) => ({ ...config }) as SourceProviderFact),
      isUserProvider,
      readBuiltinToolOverrides: async () => {
        const items = await getPluginRegistry().listPlugins(undefined, true);
        return items.flatMap((item) => {
          if (item.essential) return [];
          const override = item.globalOverride ?? item.userOverride;
          return override ? [{ id: item.id, enabled: override.enabled }] : [];
        });
      },
      readAccess: () => {
        const settings = readDeviceLinkSettings();
        return {
          remoteControlEnabled: settings.remoteControlEnabled,
          remoteDesktopEnabled: settings.remoteDesktopEnabled === true,
          keepAwake: settings.keepAwake,
        };
      },
      readHints: async () => {
        const secretStore = getProviderSecretStore();
        const installedGhostIds = new Set(listGhosts().map((ghost) => ghost.manifest.id));
        const builtinKeys = PROVIDER_SECRET_IDS.filter((id) => {
          if (id === 'xd' || id === 'xai') return false;
          if ((id === 'brave' || id === 'tavily') && installedGhostIds.has('cindy-web-search')) return false;
          if (id === 'mivo' && installedGhostIds.has('xd-mivo')) return false;
          return secretStore.has(id);
        });
        const builtinOAuthProviders = await listConnectedBuiltinOAuthProviders();
        const imChannels = configuredImChannels();
        let sshHostCount = 0;
        try {
          sshHostCount = (await getRemoteSshPoolHydrated()).list().length;
        } catch {
          sshHostCount = 0;
        }
        return {
          builtinKeys,
          imChannels,
          sshHostCount,
          ...(builtinOAuthProviders.length > 0 ? { builtinOAuthProviders } : {}),
        };
      },
      readSshHosts: listSetupSshHosts,
    },
  });

  setSetupSnapshotRemoteHandler({ handle: (raw) => service.handleRemote(raw) });
  const localGlobalSkills = async (): Promise<Skill[]> =>
    (await globalSkills()).filter(
      (skill) => skill.registryEntry?.origin !== 'installed' && skill.registryEntry?.origin !== 'published',
    );
  const handleTransfer = createSetupTransferSource({
    ownerKey,
    requesterName: async (controllerDeviceId) => {
      const { devices } = await handleListDevices(deviceDirectoryDeps());
      const device = devices.find((candidate) => candidate.deviceId === controllerDeviceId && !candidate.isSelf);
      return device ? device.name : null;
    },
    describeSecrets: describeSetupSecrets,
    describeSshHosts: async (hosts) => {
      const pool = await getRemoteSshPoolHydrated();
      return hosts.flatMap((id) => {
        const host = pool.get(id);
        return host ? [`${id} (${host.config.user}@${host.config.hostname}:${host.config.port})`] : [];
      });
    },
    describeSkills: async (names) => {
      const existing = new Set((await localGlobalSkills()).map((skill) => skill.registrySkillName ?? skill.name));
      return names.filter((name) => existing.has(name));
    },
    packSkill: async (name) => {
      const skill = (await localGlobalSkills()).find(
        (candidate) => (candidate.registrySkillName ?? candidate.name) === name,
      );
      if (!skill) throw Object.assign(new Error('SKILL_NOT_FOUND'), { code: 'SKILL_NOT_FOUND' });
      const packed = await packSkillZip(skill.absolutePath, { timeoutMs: 30_000 });
      if (packed.size > SETUP_TRANSFER_SKILL_MAX_BYTES) {
        throw Object.assign(new Error('SKILL_TOO_LARGE'), { code: 'SKILL_TOO_LARGE' });
      }
      return { buffer: packed.buffer, sha256: packed.sha256 };
    },
    sshKeyFingerprint: sshPublicKeyFingerprint,
    confirm: (prompt, timeoutMs) => confirmSetupTransfer(prompt, timeoutMs, options.getMainWindow()),
    collectSecrets: collectSetupSecrets,
    authorizeSsh: (request) => authorizeSetupSshKey(request.hosts, request.publicKey),
  });
  setSetupTransferRemoteHandler({ handle: (raw, controllerDeviceId) => handleTransfer(raw, controllerDeviceId) });

  const actions = createSetupMigrationActions(service);
  const capture = createFileCallerCapture(ownerKey, invalidate => onAppSessionInvalidated(invalidate));
  if (options.hostClient) installSetupWindow({ capture, owner: ownerKey, service });
  ipcMain.handle(SETUP_MIGRATION_IPC.SOURCES, (event) => {
    assertTrustedAppRendererEvent(event);
    return actions.sources(capture(event.sender));
  });
  ipcMain.handle(SETUP_MIGRATION_IPC.PREVIEW, (event, deviceId: unknown, rawOptions?: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof deviceId !== 'string' || deviceId.length === 0 || deviceId.length > 200) {
      throwIpcError('INVALID_PARAMS', 'deviceId required');
    }
    const forceRefresh =
      Boolean(rawOptions && typeof rawOptions === 'object' && (rawOptions as { forceRefresh?: unknown }).forceRefresh === true);
    return actions.preview(capture(event.sender), deviceId, forceRefresh ? { forceRefresh: true } : undefined);
  });
  ipcMain.handle(SETUP_MIGRATION_IPC.APPLY, (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    const sender = event.sender;
    return applyFence.admit(() => service.applyWindowRequest(
      raw,
      sender.id,
      createWindowGhostInstallConsentPrompt(sender),
      (progress) => {
        if (!sender.isDestroyed()) sender.send(SETUP_MIGRATION_IPC.PROGRESS, progress);
      },
    ));
  });
  ipcMain.handle(SETUP_MIGRATION_IPC.STATE, (event) => {
    assertTrustedAppRendererEvent(event);
    return service.state();
  });
  ipcMain.handle(SETUP_MIGRATION_IPC.RELOAD_RESUME, (event, generation: unknown, raw?: unknown) => {
    assertTrustedAppRendererEvent(event);
    const active = getActiveAppSession();
    if (event.sender !== options.getMainWindow()?.webContents || !active.dataOwnerId ||
        isAppSessionBoundaryPending() || generation !== active.generation) return null;
    if (raw !== undefined) {
      const resume = readReloadResume(raw);
      if (resume) resumeByWindow.set(event.sender, { generation: active.generation, expiresAt: Date.now() + 30_000, resume });
      return null;
    }
    const entry = resumeByWindow.get(event.sender);
    resumeByWindow.delete(event.sender);
    return entry && entry.generation === active.generation && entry.expiresAt > Date.now() ? entry.resume : null;
  });
  ipcMain.handle(SETUP_MIGRATION_IPC.DISMISS, (event, raw: unknown) => {
    assertTrustedAppRendererEvent(event);
    return actions.dismiss(capture(event.sender), parseDismissRequest(raw));
  });
  ipcMain.handle(SETUP_MIGRATION_IPC.FIRST_RUN_GUIDE, (event, rawOptions?: unknown) => {
    assertTrustedAppRendererEvent(event);
    const options =
      rawOptions && typeof rawOptions === 'object'
        ? {
            recheck: (rawOptions as { recheck?: unknown }).recheck === true,
            pendingOnly: (rawOptions as { pendingOnly?: unknown }).pendingOnly === true,
          }
        : undefined;
    return actions.guide(capture(event.sender), options?.recheck || options?.pendingOnly ? options : undefined);
  });
}

export function parseDismissRequest(raw: unknown): SetupMigrationDismissRequest {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  if (value.kind === 'checklist') return { kind: 'checklist' };
  if (value.kind === 'pending-offer') return { kind: 'pending-offer' };
  if (value.kind === 'checklist-item' && typeof value.id === 'string' && value.id.length <= 600) {
    return { kind: 'checklist-item', id: value.id };
  }
  throwIpcError('INVALID_PARAMS', 'Invalid dismiss request');
}
