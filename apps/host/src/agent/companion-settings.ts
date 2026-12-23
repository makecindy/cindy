import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import type { Effort } from '@cindy/maker-core';
import {
  effectiveSourceIdForModel,
  isModelSelectableForNewRoute,
  isModelVisible,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import type { BotSettingsOp } from '../../../desktop/src/shared/botRemoteSettings.js';
import {
  normalizeBotModelChain,
  parseRemoteBotModelChain,
  type BotModelRoute,
} from '../../../desktop/src/shared/botModelChain.js';
import type { ModelGroupsConfig } from '../../../desktop/src/shared/modelGroups.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineEffort,
  isPureHostRoutedPluginEngine,
  type PluginEngineView,
} from '../../../desktop/src/shared/pluginEngines.js';
import { normalizeBotToolCapabilities } from '../../../desktop/src/shared/botCapabilitySelection.js';
import { readBotProjectMode } from '../../../desktop/src/shared/botProjectMode.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { botProfiles, botProfileVersions } from '../../../desktop/src/main/localDb/schema.js';
import { recordBlob } from '../../../desktop/src/main/cindy-media/ledger.js';
import { setBotProfileAvatarCore } from '../../../desktop/src/main/localDb/ipc/botAvatarProfileCore.js';
import { decodeBotAvatarImage, validateBotAvatarBuffer } from '../../../desktop/src/main/localDb/ipc/botAvatarBytes.js';
import { readBotProfileProjection, type BotDirectoryOwner } from '../../../desktop/src/main/localDb/ipc/botDirectoryCore.js';
import { parseJson, safeJson } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { invalidateSessionGetFlight } from '../../../desktop/src/main/localDb/ipc/sessionGetSingleFlight.js';
import { tx as runInprocTx } from '../../../desktop/src/main/localDb/worker/opHandlers/tx.js';
import type { BotSettingsOpHandler } from '../../../desktop/src/main/localDb/ipc/botRemoteSettingsHost.js';
import {
  projectBotSettingsProfile,
  readBotSettingsPatch,
} from '../../../desktop/src/main/localDb/ipc/botRemoteSettingsOps.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import type { BotRemoteResourceSource } from '../../../desktop/src/main/localDb/ipc/bots.js';
import type { BotModelGroupPick } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import { modelGroupCandidateRoute } from '../../../desktop/src/main/model-groups/botRoutes.js';
import { readModelGroupsConfigForSelected } from '../../../desktop/src/main/model-groups/store.js';
import { resolveBotCanonicalSession } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { admitPluginEngineSwitchTarget } from '../../../desktop/src/main/maker-ipc/pluginEngineSessionAdmission.js';
import { listPluginEngineViews } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { hostBlobStore } from '../media-store.js';
import {
  createHostCompanionProfileWriter,
  type CompanionProfileSyncOptions,
  type HostCompanionProfilePorts,
} from './companion-local.js';
import type { CompanionProfileSyncResult } from './companion-runtime.js';

export const HOST_REMOTE_AVATAR_BASE64_MAX_CHARS = 80_000;

export function createHostBotModelGroupSupport(
  pickModelGroupRoute: (
    groupId: string,
    options: { dryRun: boolean; readOnlyLocal?: boolean },
  ) => Promise<{ route: { agentKind: 'cc' | 'codex' | 'pi' | 'acp'; providerId: string | null; model: string; effort?: string; agentDeviceId?: string | null } } | null>,
) {
  const previewModelGroup = async (groupId: string, options?: BotModelGroupPick): Promise<BotModelRoute | null> => {
    const pick = await pickModelGroupRoute(groupId, {
      dryRun: true,
      ...(options?.localOnly ? { readOnlyLocal: true } : {}),
    });
    return pick
      ? modelGroupCandidateRoute(
          {
            agentKind: pick.route.agentKind,
            providerId: pick.route.providerId ?? '',
            model: pick.route.model,
            ...(pick.route.agentDeviceId ? { agentDeviceId: pick.route.agentDeviceId } : {}),
          },
          groupId,
          pick.route.effort,
        )
      : null;
  };
  const fillModelGroups = async (chain: readonly BotModelRoute[]): Promise<BotModelRoute[]> => {
    const config = readModelGroupsConfigForSelected();
    return Promise.all(chain.map(async route => {
      if (!route.modelGroup) return route;
      if (!config.routes.some(group => group.id === route.modelGroup)) {
        const { modelGroup: _missing, ...plain } = route;
        return plain;
      }
      const picked = await previewModelGroup(route.modelGroup, { localOnly: true }).catch(() => null);
      return picked ? { ...picked, modelGroup: route.modelGroup } : route;
    }));
  };
  return { previewModelGroup, fillModelGroups };
}

export interface HostBotModelValidationPorts {
  readProviders(): Promise<ProviderView[]>;
  availableAgents(): ReadonlySet<'cc' | 'codex' | 'pi'>;
  modelVisibilityOverride?(agent: AgentKind, providerId: string, modelId: string): boolean | undefined;
  listPluginEngines?(): readonly PluginEngineView[];
  readModelDisableOverrides?(): ReturnType<typeof readModelDisableOverrides>;
  defaultModelGroups?(): ModelGroupsConfig;
  previewModelGroup?(groupId: string): Promise<BotModelRoute | null>;
}

export function createHostCompanionRuntimeRefresher(ports: {
  refreshBotModelRoute(sessionId: string): Promise<unknown>;
  refreshCompanionResources(sessionId: string): void;
  warn(message: string, details: Record<string, unknown>): void;
}): (sessionId: string, reason: 'model' | 'profile') => void {
  return (sessionId, reason) => {
    try {
      ports.refreshCompanionResources(sessionId);
    } catch (error) {
      ports.warn('companion profile refresh deferred', { sessionId, error: String(error) });
    }
    if (reason === 'model') {
      void ports.refreshBotModelRoute(sessionId).catch(error =>
        ports.warn('companion model route refresh deferred', { sessionId, error: String(error) }));
    }
  };
}

export async function validateHostBotModelRoute(
  route: BotModelRoute,
  ports: HostBotModelValidationPorts,
): Promise<boolean> {
  if (route.agentDeviceId) return false;
  if (route.modelGroup) {
    if (ports.defaultModelGroups) {
      let groups: ModelGroupsConfig;
      try {
        groups = ports.defaultModelGroups();
      } catch {
        return false;
      }
      if (!groups.routes.some(group => group.id === route.modelGroup)) return false;
    }
    if (!ports.previewModelGroup) return false;
    const picked = await ports.previewModelGroup(route.modelGroup).catch(() => null);
    if (!picked) return false;
    return validateHostBotModelRoute({ ...picked, modelGroup: undefined }, ports);
  }
  if (route.harness === 'acp') {
    if (route.fastMode) return false;
    if (!route.providerId) return false;
    const engines = (ports.listPluginEngines ?? listPluginEngineViews)();
    const engine = engines.find(
      item =>
        item.providerId === route.providerId
        && item.availability.state !== 'unavailable'
        && !item.suspended,
    );
    if (!engine || isPureHostRoutedPluginEngine(engine)) return false;
    const offered = engine.models.find(model => model.id === route.model);
    if (!offered && (route.model !== PLUGIN_ENGINE_DEFAULT_MODEL || engine.defaultModelAllowed === false)) {
      return false;
    }
    if (route.effort && (!isPluginEngineEffort(route.effort) || !offered?.efforts?.includes(route.effort))) {
      return false;
    }
    try {
      admitPluginEngineSwitchTarget(
        {
          providerId: route.providerId,
          model: route.model,
          ...(route.effort ? { effort: route.effort } : {}),
        },
        engines,
        (ports.readModelDisableOverrides ?? readModelDisableOverrides)(),
      );
    } catch {
      return false;
    }
    return true;
  }

  const agent: AgentKind = route.harness === 'claude' ? 'claude-code' : route.harness;
  const dbAgent = agent === 'claude-code' ? 'cc' : agent;
  if (!ports.availableAgents().has(dbAgent)) return false;
  const providers = await ports.readProviders();
  const eligible = providers
    .filter(provider => provider.connected && !provider.suspended && !provider.modelDiscoveryFailure)
    .map(provider => ({
      ...provider,
      models: {
        ...provider.models,
        [agent]: (provider.models[agent] ?? []).filter(model =>
          isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
          && isModelVisible(
            ports.modelVisibilityOverride?.(agent, provider.id, model.id),
            model.defaultEnabled,
          ),
        ),
      },
    }));
  const resolvedProviderId = effectiveSourceIdForModel(eligible, route.providerId, route.model, agent);
  if (!resolvedProviderId) return false;
  const provider = eligible.find(candidate => candidate.id === resolvedProviderId);
  const model = provider?.models[agent]?.find(candidate => candidate.id === route.model);
  if (!model) return false;
  if (route.effort && !model.efforts.includes(route.effort as Effort)) return false;
  if (route.fastMode && model.supportsFastMode !== true) return false;
  if (route.fastMode === 'ultrafast' && (agent !== 'codex' || model.supportsUltrafastMode !== true)) return false;
  return true;
}

const storeAvatar: NonNullable<Parameters<typeof setBotProfileAvatarCore>[2]['store']> = async (image, db, check) => {
  const mimeType = validateBotAvatarBuffer(image.buffer);
  check();
  const written = await hostBlobStore.writeBlob({ buffer: image.buffer, mimeType });
  check();
  await recordBlob(
    { hash: written.hash, ext: written.ext, mimeType: written.mimeType, bytes: written.bytes, isCache: false },
    db,
  );
  check();
  return written;
};

export interface HostCompanionSettingsServicePorts extends Omit<HostCompanionProfilePorts, 'onChanged'> {
  onChanged(botId: string, change?: { nameOnly?: boolean }): void;
  syncCloudProfile?(botId: string, options?: CompanionProfileSyncOptions): Promise<CompanionProfileSyncResult>;
  isBotVisible(botId: string): Promise<boolean>;
  isTurnRunning(sessionId: string): boolean;
  isProfileHeld(): boolean;
  requestRuntimeRefresh?(sessionId: string, reason: 'model' | 'profile'): void;
  defaultModelChain(): Promise<BotModelRoute[]>;
  setDefaultModelChain(chain: BotModelRoute[], assertWritable: () => void): Promise<BotModelRoute[]>;
  defaultModelGroups?(): ModelGroupsConfig;
  fillModelGroups?(chain: readonly BotModelRoute[]): Promise<BotModelRoute[]>;
  deleteCompanion?(
    botId: string,
    options: { confirmName?: string; keepLocalProject?: boolean },
    guard: () => Promise<void>,
  ): Promise<{ warnings?: string[]; cleanupPending?: boolean }>;
}

export interface HostCompanionRemoteSettingsSource {
  source: BotRemoteResourceSource;
  identity: string;
  userContext: string;
  memory: boolean;
  permissions: 'ask' | 'auto' | 'trusted';
  modelChain: BotModelRoute[];
  followsDefault: boolean;
  skills: string[];
  connections: string[];
  toolsets: string[];
  projectMode?: true;
}

export function createHostCompanionSettingsService(ports: HostCompanionSettingsServicePorts) {
  function captureOwner(write: boolean, extraGuard?: () => void): BotDirectoryOwner {
    const scope = activeOwnerScopeKey();
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot || !scope || isAppSessionBoundaryPending()) {
      throwIpcError('PRECONDITION_FAILED', 'Companion owner unavailable');
    }
    const assertCurrent = () => {
      extraGuard?.();
      if (write && ports.isProfileHeld()) {
        throwIpcError('PRECONDITION_FAILED', 'Host profile is held by Desktop');
      }
      if (
        isAppSessionBoundaryPending()
        || getCurrentDbClientSnapshot() !== snapshot
        || activeOwnerScopeKey() !== scope
      ) {
        throwIpcError('PRECONDITION_FAILED', 'Account changed');
      }
    };
    assertCurrent();
    return { client: snapshot.client, userDataDir: ownerScopedUserDataPath(), assertCurrent };
  }

  async function validateChain(chain: readonly BotModelRoute[], assertCurrent: () => void): Promise<void> {
    if (!chain.length) throwIpcError('INVALID_PARAMS', 'Model route unavailable');
    for (const route of chain) {
      const valid = await ports.validateTaskModel(route);
      assertCurrent();
      if (!valid) throwIpcError('INVALID_PARAMS', 'Model route unavailable');
    }
  }

  async function readProfile(botId: string, assertExternal?: () => void) {
    const owner = captureOwner(false, assertExternal);
    const [row] = await owner.client.drizzle
      .select()
      .from(botProfiles)
      .where(eq(botProfiles.id, botId))
      .limit(1);
    owner.assertCurrent();
    if (!row || !isBotVisibleRemotely(row)) {
      throwIpcError('NOT_FOUND', 'Buddy unavailable');
    }
    const canonical = await resolveBotCanonicalSession(row.id, owner.client);
    owner.assertCurrent();
    const projected = await readBotProfileProjection(owner, row, canonical.sessionId, null, {
      isTurnRunning: ports.isTurnRunning,
      readModelChain: config => ports.readEffectiveBotModelChain(config),
    });
    owner.assertCurrent();
    return {
      ...projected,
      sessions: projected.sessions.map(({ threadLinkArchived: _archived, ...session }) => session),
    };
  }

  async function readRemoteSettingsSource(
    botId: string,
    assertExternal?: () => void,
  ): Promise<HostCompanionRemoteSettingsSource> {
    const owner = captureOwner(false, assertExternal);
    const [row] = await owner.client.drizzle
      .select()
      .from(botProfiles)
      .where(eq(botProfiles.id, botId))
      .limit(1);
    owner.assertCurrent();
    if (!row || !isBotVisibleRemotely(row)) {
      throwIpcError('NOT_FOUND', 'Buddy unavailable');
    }
    const canonical = await resolveBotCanonicalSession(row.id, owner.client);
    owner.assertCurrent();
    const [version] = await owner.client.drizzle
      .select()
      .from(botProfileVersions)
      .where(and(eq(botProfileVersions.botId, botId), eq(botProfileVersions.version, row.currentVersion)))
      .limit(1);
    owner.assertCurrent();
    const config = normalizeBotToolCapabilities(parseJson(version?.capabilitiesJson ?? '{}'));
    const modelChain = await ports.readEffectiveBotModelChain(config);
    owner.assertCurrent();
    const strings = (value: unknown) =>
      Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
    const source: BotRemoteResourceSource = {
      id: row.id,
      name: row.displayName,
      description: row.description,
      avatar: row.avatar,
      avatarColor: row.avatarColor,
      status: row.status,
      canonicalSessionId: canonical.sessionId ?? undefined,
      lastMessagePreview: null,
      lastMessageAt: null,
      lastMessageRole: null,
      needsAttention: false,
      hiddenAt: row.hiddenAt,
      pinnedAt: row.pinnedAt,
      activityAt: row.updatedAt,
      currentVersion: row.currentVersion,
      updatedAt: row.updatedAt,
    };
    return {
      source,
      identity: version?.identitySource ?? '',
      userContext: typeof config.userContextSource === 'string' ? config.userContextSource : '',
      memory: config.memory !== false,
      permissions: config.permissions === 'trusted' || config.permissions === 'auto' ? config.permissions : 'ask',
      modelChain,
      followsDefault:
        !(Array.isArray(config.modelChainOverride) && config.modelChainOverride.length > 0)
        && (
          config.modelChainOverride === null
          || config.modelOverride === null
          || (!Array.isArray(config.modelChainOverride) && !Array.isArray(config.modelChain) && typeof config.model !== 'string')
        ),
      skills: strings(config.skills),
      connections: strings(config.mcpServers),
      toolsets: strings(config.toolsets),
      ...(readBotProjectMode(config) ? { projectMode: true as const } : {}),
    };
  }

  async function resolveExplicitModelGroupsForWrite(chain: readonly BotModelRoute[]): Promise<BotModelRoute[]> {
    const hasGroups = chain.some(route => Boolean(route.modelGroup));
    if (!hasGroups) return [...chain];
    const config = ports.defaultModelGroups ? ports.defaultModelGroups() : readModelGroupsConfigForSelected();
    for (const route of chain) {
      if (route.modelGroup && !config.routes.some(group => group.id === route.modelGroup)) {
        throwIpcError('INVALID_PARAMS', 'Model route unavailable');
      }
    }
    if (ports.fillModelGroups) {
      const filled = await ports.fillModelGroups(chain);
      for (let i = 0; i < chain.length; i++) {
        if (chain[i]!.modelGroup && filled[i]?.modelGroup !== chain[i]!.modelGroup) {
          throwIpcError('INVALID_PARAMS', 'Model route unavailable');
        }
      }
      return filled;
    }
    return chain.map(route => {
      if (!route.modelGroup) return route;
      const group = config.routes.find(item => item.id === route.modelGroup);
      if (!group) throwIpcError('INVALID_PARAMS', 'Model route unavailable');
      const firstLocal = group.candidates.find(candidate => !candidate.agentDeviceId);
      if (!firstLocal) throwIpcError('INVALID_PARAMS', 'Model route unavailable');
      return modelGroupCandidateRoute(
        {
          agentKind: firstLocal.agentKind,
          providerId: firstLocal.providerId ?? '',
          model: firstLocal.model,
        },
        route.modelGroup,
        group.effort,
      );
    });
  }

  async function materializeModelGroups(
    patch: Record<string, unknown>,
    assertCurrent: () => void,
  ): Promise<Record<string, unknown>> {
    const capabilities = patch.capabilities as Record<string, unknown> | undefined;
    if (!capabilities || capabilities.modelChainOverride === null) return patch;
    const chain = normalizeBotModelChain(capabilities.modelChainOverride ?? capabilities.modelChain);
    if (!chain.some(route => route.modelGroup)) return patch;
    const filled = await resolveExplicitModelGroupsForWrite(chain);
    assertCurrent();
    const primary = filled[0];
    if (!primary) return patch;
    const { model, providerId, effort, fastMode } = primary;
    return {
      ...patch,
      capabilities: {
        ...capabilities,
        modelChain: filled,
        ...(Array.isArray(capabilities.modelChainOverride) ? { modelChainOverride: filled } : {}),
        ...(capabilities.modelOverride != null ? { modelOverride: { model, providerId, effort, fastMode } } : {}),
      },
    };
  }

  function hasNonModelProfileFields(input: Record<string, unknown>): boolean {
    if (
      input.name !== undefined
      || input.displayName !== undefined
      || input.description !== undefined
      || input.identitySource !== undefined
      || input.userContextSource !== undefined
      || input.avatar !== undefined
      || input.avatarColor !== undefined
      || input.skills !== undefined
      || input.gender !== undefined
    ) {
      return true;
    }
    const capabilities = input.capabilities;
    if (capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities)) {
      for (const key of Object.keys(capabilities as Record<string, unknown>)) {
        if (key !== 'modelChainOverride' && key !== 'modelOverride' && key !== 'modelChain' && key !== 'model') {
          return true;
        }
      }
    }
    return false;
  }

  type UpdateProfileOptions = {
    assertBeforeCommit?: (rawDb?: Database.Database) => void;
    beforeWrite?: () => Promise<void>;
    skipReadBack?: boolean;
    skipImmediateCloudSync?: boolean;
  };
  type ProjectedBotProfile = Awaited<ReturnType<typeof readProfile>>;

  function updateProfile(
    input: Record<string, unknown>,
    expectedVersion: number | undefined,
    assertExternal: (() => void) | undefined,
    options: UpdateProfileOptions & { skipReadBack: true },
  ): Promise<ProjectedBotProfile | undefined>;
  function updateProfile(
    input: Record<string, unknown>,
    expectedVersion?: number,
    assertExternal?: () => void,
    options?: Omit<UpdateProfileOptions, 'skipReadBack'> & { skipReadBack?: false },
  ): Promise<ProjectedBotProfile>;
  function updateProfile(
    input: Record<string, unknown>,
    expectedVersion?: number,
    assertExternal?: () => void,
    options?: UpdateProfileOptions,
  ): Promise<ProjectedBotProfile | undefined>;
  async function updateProfile(
    input: Record<string, unknown>,
    expectedVersion?: number,
    assertExternal?: () => void,
    options?: UpdateProfileOptions,
  ): Promise<ProjectedBotProfile | undefined> {
    const owner = captureOwner(true, assertExternal);
    const botId = typeof input.id === 'string' ? input.id : '';
    if (!botId) throwIpcError('INVALID_PARAMS', 'Buddy required');
    const alsoNeedsProfileRefresh = hasNonModelProfileFields(input);
    const touchesName = typeof input.name === 'string' && input.name.trim().length > 0;
    const touchesAvatar = input.avatar !== undefined || input.avatarImageBase64 !== undefined;
    const nameOnly = touchesName && !touchesAvatar;
    return withBotProfileLocks([botId], async () => {
      owner.assertCurrent();
      options?.assertBeforeCommit?.();
      await options?.beforeWrite?.();
      owner.assertCurrent();
      options?.assertBeforeCommit?.();
      const capabilities = input.capabilities as { modelChainOverride?: BotModelRoute[] | null } | undefined;
      if (Array.isArray(capabilities?.modelChainOverride)) {
        await validateChain(capabilities.modelChainOverride, () => {
          owner.assertCurrent();
          options?.assertBeforeCommit?.();
        });
      }
      owner.assertCurrent();
      options?.assertBeforeCommit?.();

      let committed = false;
      const guardedClient: DbClient = options?.assertBeforeCommit && owner.client.withMemberDatabase
        ? new Proxy(owner.client, {
            get(target, prop, receiver) {
              if (prop === 'tx') {
                return async (name: string, args: unknown, transfer?: unknown[], preSend?: () => void) => {
                  if (name !== 'bots.updateProfile') {
                    return target.tx(name as never, args as never, transfer, preSend);
                  }
                  let result: unknown;
                  target.withMemberDatabase!(rawDb => {
                    invalidateSessionGetFlight();
                    try {
                      rawDb.transaction(() => {
                        preSend?.();
                        owner.assertCurrent();
                        options.assertBeforeCommit!(rawDb);
                        result = runInprocTx(rawDb, { name, args }, preSend);
                      }).immediate();
                    } finally {
                      invalidateSessionGetFlight();
                    }
                  });
                  committed = true;
                  return result;
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          })
        : owner.client;

      const writerOwner: BotDirectoryOwner = {
        client: guardedClient,
        userDataDir: owner.userDataDir,
        assertCurrent: () => {
          if (committed && options?.skipReadBack) return;
          owner.assertCurrent();
          if (!committed) options?.assertBeforeCommit?.();
        },
      };

      const writer = createHostCompanionProfileWriter({
        ...ports,
        onChanged: id => ports.onChanged(id, nameOnly ? { nameOnly: true } : undefined),
        captureOwner: () => writerOwner,
        readProfile: options?.skipReadBack
          ? async () => undefined
          : (_client, id) => readProfile(id, owner.assertCurrent),
        requestRuntimeRefresh: (sessionId, reason) => {
          ports.requestRuntimeRefresh?.(sessionId, reason);
          if (reason === 'model' && alsoNeedsProfileRefresh) {
            ports.requestRuntimeRefresh?.(sessionId, 'profile');
          }
        },
      });
      try {
        const updated = await writer.updateBotProfile(input, expectedVersion);
        if (options?.skipReadBack) {
          if (!options?.skipImmediateCloudSync && (touchesName || touchesAvatar) && ports.syncCloudProfile) {
            await ports.syncCloudProfile(botId, { preserveCloudAvatar: nameOnly }).catch(() => undefined);
          }
          return updated;
        }
        owner.assertCurrent();
        if (!options?.skipImmediateCloudSync && (touchesName || touchesAvatar) && ports.syncCloudProfile) {
          await ports.syncCloudProfile(botId, { preserveCloudAvatar: nameOnly }).catch(() => undefined);
        }
        return updated ?? readProfile(botId, owner.assertCurrent);
      } catch (error) {
        if (committed && options?.skipReadBack) return undefined;
        throw error;
      }
    });
  }

  async function setAvatarImage(
    botId: string,
    image: { buffer: Buffer; mimeType: string },
    expectedVersion?: number,
    expectedAvatar?: string,
    assertExternal?: () => void,
    options?: {
      assertBeforeCommit?: (rawDb?: Database.Database) => void;
      skipReadBack?: boolean;
    },
  ) {
    const owner = captureOwner(true, assertExternal);
    if (!botId) throwIpcError('INVALID_PARAMS', 'Buddy required');
    return withBotProfileLocks([botId], async () => {
      owner.assertCurrent();
      options?.assertBeforeCommit?.();

      if (options?.assertBeforeCommit && owner.client.withMemberDatabase) {
        const mimeType = validateBotAvatarBuffer(image.buffer);
        owner.assertCurrent();
        options.assertBeforeCommit();
        const written = await hostBlobStore.writeBlob({
          buffer: image.buffer,
          mimeType,
          assertStillValid: () => {
            owner.assertCurrent();
            options.assertBeforeCommit!();
          },
        });
        let committed = false;
        try {
          owner.client.withMemberDatabase(rawDb => {
            invalidateSessionGetFlight();
            try {
              rawDb.transaction(() => {
                owner.assertCurrent();
                options.assertBeforeCommit!(rawDb);
                const current = rawDb
                  .prepare('SELECT current_version AS currentVersion, status, avatar FROM bot_profiles WHERE id = ?')
                  .get(botId) as { currentVersion: number; status: string; avatar: string } | undefined;
                if (!current) throwIpcError('NOT_FOUND', 'Bot 不存在');
                if (expectedVersion !== undefined && current.currentVersion !== expectedVersion) {
                  throwIpcError('PRECONDITION_FAILED', 'Buddy changed');
                }
                if (current.status === 'archived') {
                  throwIpcError('PRECONDITION_FAILED', '已停止的 Bot 不能修改头像');
                }
                const version = rawDb
                  .prepare('SELECT identity_source AS identitySource, capabilities_json AS capabilitiesJson FROM bot_profile_versions WHERE bot_id = ? AND version = ?')
                  .get(botId, current.currentVersion) as { identitySource: string; capabilitiesJson: string } | undefined;
                if (!version) throwIpcError('PRECONDITION_FAILED', 'Bot Profile 版本不存在');
                const now = Date.now();
                rawDb
                  .prepare(
                    `INSERT INTO media_blobs (hash, ext, mime_type, bytes, is_cache, created_at, last_access_at)
                     VALUES (?, ?, ?, ?, 0, ?, ?)
                     ON CONFLICT(hash) DO UPDATE SET is_cache = 0, last_access_at = excluded.last_access_at`,
                  )
                  .run(written.hash, written.ext, written.mimeType, written.bytes, now, now);
                const capabilities = parseJson(version.capabilitiesJson);
                const clearsFallback = capabilities.cloudAvatarFallback === true;
                delete capabilities.cloudAvatarFallback;
                runInprocTx(rawDb, {
                  name: 'bots.updateProfile',
                  args: {
                    id: botId,
                    avatar: written.url,
                    identitySource: version.identitySource,
                    capabilitiesJson: safeJson(capabilities),
                    profileContentChanged: clearsFallback,
                    expectedCurrentVersion: current.currentVersion,
                    expectedAvatar: expectedAvatar ?? current.avatar,
                    botAvatarRef: { id: randomUUID(), hash: written.hash, createdAt: now },
                    now,
                  },
                });
              }).immediate();
            } finally {
              invalidateSessionGetFlight();
            }
          });
          committed = true;
        } catch (error) {
          if (!committed && !written.deduplicated) {
            try {
              const referenced = owner.client.withMemberDatabase(rawDb =>
                Boolean(rawDb.prepare('SELECT 1 FROM media_blobs WHERE hash = ? LIMIT 1').get(written.hash)),
              );
              if (!referenced) {
                await hostBlobStore.deleteBlobFile(written.hash, written.ext, 'blobs').catch(() => {});
              }
            } catch {}
          }
          throw error;
        }
        try {
          owner.assertCurrent();
          ports.onChanged(botId);
          if (ports.syncCloudProfile) {
            await ports.syncCloudProfile(botId, { preserveCloudAvatar: false }).catch(() => undefined);
          }
        } catch {
          if (!options.skipReadBack) throwIpcError('PRECONDITION_FAILED', 'Account changed');
        }
        if (options.skipReadBack) return undefined;
        return readProfile(botId, owner.assertCurrent);
      }

      await setBotProfileAvatarCore(
        botId,
        image,
        { client: owner.client, store: storeAvatar, assertCurrent: owner.assertCurrent },
        expectedVersion,
        expectedAvatar,
      );
      owner.assertCurrent();
      ports.onChanged(botId);
      if (ports.syncCloudProfile) {
        await ports.syncCloudProfile(botId, { preserveCloudAvatar: false }).catch(() => undefined);
      }
      if (options?.skipReadBack) return undefined;
      return readProfile(botId, owner.assertCurrent);
    });
  }

  async function setAvatar(
    botId: string,
    avatarImageBase64: string,
    expectedVersion?: number,
    expectedAvatar?: string,
    assertExternal?: () => void,
  ) {
    const image = decodeBotAvatarImage(avatarImageBase64);
    if (!image) throwIpcError('INVALID_PARAMS', 'Avatar required');
    return setAvatarImage(botId, image, expectedVersion, expectedAvatar, assertExternal);
  }

  async function setDefaultModelChain(chain: BotModelRoute[], assertExternal: () => void): Promise<BotModelRoute[]> {
    const owner = captureOwner(true, assertExternal);
    const filled = await resolveExplicitModelGroupsForWrite(chain);
    owner.assertCurrent();
    await validateChain(filled, owner.assertCurrent);
    owner.assertCurrent();
    const written = await ports.setDefaultModelChain(filled, owner.assertCurrent);
    owner.assertCurrent();
    return written;
  }

  const botOf = (botId: string | null) => {
    if (!botId) throwIpcError('INVALID_PARAMS', 'Buddy required');
    return botId;
  };

  const toBotSettingsOps = (): Partial<Record<BotSettingsOp, BotSettingsOpHandler>> => ({
    'profile.get': async call => ({
      profile: projectBotSettingsProfile(await readProfile(botOf(call.botId), call.assertCurrent)),
    }),
    'profile.update': async call => {
      const botId = botOf(call.botId);
      const patch = await materializeModelGroups(readBotSettingsPatch(call.args.patch), call.assertCurrent);
      call.assertCurrent();
      return {
        profile: projectBotSettingsProfile(await updateProfile({ id: botId, ...patch }, undefined, call.assertCurrent)),
      };
    },
    'profile.acceptModelSelection': async call => {
      const botId = botOf(call.botId);
      const patch = readBotSettingsPatch(call.args.patch, true);
      const version = call.args.expectedVersion;
      if (!Number.isSafeInteger(version) || (version as number) < 1) {
        throwIpcError('INVALID_PARAMS', 'Invalid profile version');
      }
      const resolved = await materializeModelGroups(patch, call.assertCurrent);
      call.assertCurrent();
      return {
        profile: projectBotSettingsProfile(
          await updateProfile(
            { id: botId, ...resolved, acceptSavedModelSelectionVersion: version },
            undefined,
            call.assertCurrent,
          ),
        ),
      };
    },
    'profile.chooseAvatar': async call => {
      const botId = botOf(call.botId);
      const raw = call.args.avatarImageBase64;
      if (typeof raw !== 'string' || !raw || raw.length > HOST_REMOTE_AVATAR_BASE64_MAX_CHARS) {
        throwIpcError('INVALID_PARAMS', 'avatarImageBase64 is invalid');
      }
      return {
        profile: projectBotSettingsProfile(
          await setAvatar(botId, raw, undefined, undefined, call.assertCurrent),
        ),
      };
    },
    'models.default': async call => {
      call.assertCurrent();
      let modelGroups: ModelGroupsConfig | undefined;
      try {
        modelGroups = ports.defaultModelGroups?.();
      } catch {
        modelGroups = undefined;
      }
      const modelChain = await ports.defaultModelChain();
      call.assertCurrent();
      return { modelChain, ...(modelGroups?.routes.length ? { modelGroups } : {}) };
    },
    'models.setDefault': async call => {
      let raw = call.args.modelChain;
      if (typeof raw === 'string') {
        try {
          raw = JSON.parse(raw);
        } catch {
          throwIpcError('INVALID_PARAMS', 'modelChain is invalid');
        }
      }
      const chain = parseRemoteBotModelChain(raw);
      if (!chain) throwIpcError('INVALID_PARAMS', 'modelChain is invalid');
      return { modelChain: await setDefaultModelChain(chain, call.assertCurrent) };
    },
  });

  return {
    isBotVisible: ports.isBotVisible,
    readProfile,
    readRemoteSettingsSource,
    updateProfile,
    setAvatar,
    setAvatarImage,
    defaultModelChain: ports.defaultModelChain,
    defaultModelGroups: ports.defaultModelGroups,
    fillModelGroups: ports.fillModelGroups,
    setDefaultModelChain,
    deleteCompanion: ports.deleteCompanion,
    toBotSettingsOps,
  };
}
