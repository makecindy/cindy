import { realpath } from 'node:fs/promises';
import { hostname } from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { and, eq } from 'drizzle-orm';
import {
  teammateProfilePatch,
  type BotCapabilityCallbacks,
  type BotControlState,
} from '@cindy/mcps';
import {
  effectiveSourceIdForModel,
  isModelSelectableForNewRoute,
  isModelVisible,
  type AgentKind,
  type ProviderView,
} from '@cindy/model-providers';
import { BOT_AVATAR_MAX_BYTES } from '../../../desktop/src/shared/botAvatarValue.js';
import { normalizeBotToolCapabilities } from '../../../desktop/src/shared/botCapabilitySelection.js';
import { parseRemoteBotModelChain, type BotModelRoute } from '../../../desktop/src/shared/botModelChain.js';
import { readBotProjectMode } from '../../../desktop/src/shared/botProjectMode.js';
import { findModelGroupRoute, type ModelGroupsConfig } from '../../../desktop/src/shared/modelGroups.js';
import {
  PLUGIN_ENGINE_DEFAULT_MODEL,
  isPluginEngineEffort,
  isPureHostRoutedPluginEngine,
  pluginEngineKeyFromProviderId,
  type PluginEngineEffort,
  type PluginEngineView,
} from '../../../desktop/src/shared/pluginEngines.js';
import {
  activeOwnerScopeKey,
  isAppSessionBoundaryPending,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import { isCompanionShadowed } from '../../../desktop/src/main/companion-cloud/homes.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { validateBotAvatarBuffer } from '../../../desktop/src/main/localDb/ipc/botAvatarBytes.js';
import { parseJson } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { botProfiles, botProfileVersions, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { readExplicitBotModelChain } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.js';
import { teammateWorkspaceDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { admitPluginEngineSwitchTarget } from '../../../desktop/src/main/maker-ipc/pluginEngineSessionAdmission.js';
import { listPluginEngineViews } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.js';
import { buildAiModelGroupDiscovery } from '../../../desktop/src/main/model-groups/aiDiscovery.js';
import { readBoundedFileNoFollow } from '../../../desktop/src/main/utils/readBoundedFile.js';
import type { createHostCompanionSettingsService } from './companion-settings.js';
import { holdRefusal, type ProfileHold } from './profile-hold.js';

interface HostDefaultModelRoute {
  harness: 'claude' | 'codex' | 'pi' | 'acp';
  providerId: string | null;
  model: string;
  effort: string;
  fastMode: boolean | 'ultrafast';
  agentDeviceId?: string | null;
  modelGroup?: string;
  modelGroupName?: string;
}

const APP_DEFAULT_MODEL_GROUP_ID_PREFIX = 'model-group:';

export interface HostCompanionSelfProfileTurnInput {
  key: string;
  ownerInput: boolean;
  boundary: string;
  permission?: {
    permissionMode: string;
    planModeEnabled?: boolean;
    isCurrent?: () => boolean;
  } | null;
}

export interface HostCompanionSelfProfileExternalPorts {
  settings(): ReturnType<typeof createHostCompanionSettingsService> | null;
  readEffectiveBotModelChain(config: Record<string, unknown>): Promise<BotModelRoute[]>;
  readProviders(): Promise<ProviderView[]>;
  availableAgents(): ReadonlySet<'cc' | 'codex' | 'pi'>;
  modelVisibilityOverride?(agent: AgentKind, providerId: string, modelId: string): boolean | undefined;
  listPluginEngines?(): readonly PluginEngineView[];
  readModelDisableOverrides?(): ReturnType<typeof readModelDisableOverrides>;
  defaultModelGroups?(): ModelGroupsConfig;
  previewModelGroup?(groupId: string): Promise<BotModelRoute | null>;
  profileHoldGeneration?(): number;
}

export interface HostCompanionSelfProfilePorts extends HostCompanionSelfProfileExternalPorts {
  current(): boolean;
  selfDeviceId?(): string | null;
  profileHold?(): ProfileHold | null;
  isCallerBlocked(sessionId: string): boolean;
  readTurnInput(sessionId: string): HostCompanionSelfProfileTurnInput | null;
  confirmUpdate(sessionId: string, args: Record<string, unknown>): Promise<boolean>;
}

interface HostModelChoice {
  id: string;
  kind?: 'custom_route';
  name?: string;
  note?: string;
  models?: string[];
  strategy?: string;
  route: HostDefaultModelRoute;
  efforts: string[];
  supportsFastMode: boolean;
  supportsUltrafastMode: boolean;
  teammateOnly?: true;
  engine?: string;
  displayName?: string;
}

class SelfProfileError extends Error {
  constructor(readonly errorCode: string, message: string) {
    super(message);
  }
}

const strings = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];

function normalizeRequestedDeviceId(agentDeviceId: string | null | undefined, selfDeviceId: string | null): string | null {
  if (!agentDeviceId || agentDeviceId === 'local') return null;
  const trimmed = agentDeviceId.trim();
  if (!trimmed || trimmed === 'local') return null;
  if (selfDeviceId && trimmed === selfDeviceId) return null;
  return trimmed;
}

function parseLocalModelChoiceId(id: string): {
  harness: HostDefaultModelRoute['harness'];
  providerId: string | null;
  model: string;
} | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(id);
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  const [harness, providerId, model] = parsed;
  if (harness !== 'claude' && harness !== 'codex' && harness !== 'pi' && harness !== 'acp') return null;
  if (providerId !== null && (typeof providerId !== 'string' || !providerId)) return null;
  if (typeof model !== 'string' || !model.trim()) return null;
  return { harness, providerId, model };
}

function savedModelChoiceEffortError(
  choice: { route: Pick<BotModelRoute, 'modelGroup'>; efforts: readonly string[] },
  effort: string | undefined,
): string | undefined {
  if (effort === undefined) return;
  if (choice.route.modelGroup) {
    return '自定义路由沿用路由及来源的推理强度；请选择路由时省略 effort，如需更改默认档位请在智能路由设置中修改';
  }
  if (effort !== '' && !choice.efforts.includes(effort)) {
    return '该模型或思考档不可用，请重新查询已启用模型';
  }
}

function toAppDefaultModelRoute(route: BotModelRoute): HostDefaultModelRoute {
  return {
    harness: route.harness,
    providerId: route.providerId ?? null,
    model: route.model,
    effort: route.effort ?? '',
    fastMode: route.fastMode ?? false,
    ...(route.agentDeviceId !== undefined ? { agentDeviceId: route.agentDeviceId } : {}),
    ...(route.modelGroup ? { modelGroup: route.modelGroup } : {}),
  };
}

function readModelGroupsSafe(ports: HostCompanionSelfProfilePorts): ModelGroupsConfig {
  try {
    return ports.defaultModelGroups?.() ?? { routes: [] };
  } catch {
    return { routes: [] };
  }
}

async function listLocalModelChoices(
  ports: HostCompanionSelfProfilePorts,
  assertCurrent: () => void,
): Promise<{ current: HostDefaultModelRoute | null; available: HostModelChoice[] }> {
  const settings = ports.settings();
  const [providers, defaultChain] = await Promise.all([
    ports.readProviders(),
    settings ? settings.defaultModelChain().catch(() => []) : Promise.resolve([]),
  ]);
  assertCurrent();

  const availableAgents = ports.availableAgents();
  const eligible = providers
    .filter(provider => provider.connected && !provider.suspended && !provider.modelDiscoveryFailure)
    .map(provider => ({
      ...provider,
      models: {
        'claude-code': (provider.models['claude-code'] ?? []).filter(model =>
          isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
          && isModelVisible(ports.modelVisibilityOverride?.('claude-code', provider.id, model.id), model.defaultEnabled),
        ),
        codex: (provider.models.codex ?? []).filter(model =>
          isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
          && isModelVisible(ports.modelVisibilityOverride?.('codex', provider.id, model.id), model.defaultEnabled),
        ),
        pi: (provider.models.pi ?? []).filter(model =>
          isModelSelectableForNewRoute(model, { userProvider: provider.source === 'user' })
          && isModelVisible(ports.modelVisibilityOverride?.('pi', provider.id, model.id), model.defaultEnabled),
        ),
      },
    }));

  const builtinChoices: HostModelChoice[] = [];
  for (const provider of eligible) {
    for (const agent of ['claude-code', 'codex', 'pi'] as const) {
      const dbAgent = agent === 'claude-code' ? 'cc' : agent;
      if (!availableAgents.has(dbAgent)) continue;
      const harness = agent === 'claude-code' ? 'claude' as const : agent;
      for (const model of provider.models[agent] ?? []) {
        const resolvedProviderId = effectiveSourceIdForModel(eligible, provider.id, model.id, agent);
        if (resolvedProviderId !== provider.id) continue;
        const defaultEffort = model.defaultEffort && model.efforts.includes(model.defaultEffort) ? model.defaultEffort : '';
        builtinChoices.push({
          id: JSON.stringify([harness, provider.id, model.id]),
          route: {
            harness,
            providerId: provider.id,
            model: model.id,
            effort: defaultEffort,
            fastMode: false,
          },
          efforts: [...model.efforts],
          supportsFastMode: model.supportsFastMode === true,
          supportsUltrafastMode: agent === 'codex' && model.supportsUltrafastMode === true,
        });
      }
    }
  }

  const disableOverrides = (ports.readModelDisableOverrides ?? readModelDisableOverrides)();
  const engines = (ports.listPluginEngines ?? listPluginEngineViews)();
  const pluginChoices: HostModelChoice[] = [];
  for (const engine of engines) {
    if (
      !pluginEngineKeyFromProviderId(engine.providerId)
      || engine.availability.state === 'unavailable'
      || engine.hidden
      || engine.suspended
      || isPureHostRoutedPluginEngine(engine)
    ) {
      continue;
    }
    const offeredModels = engine.defaultModelAllowed === false || engine.models.some(model => model.id === PLUGIN_ENGINE_DEFAULT_MODEL)
      ? engine.models
      : [{ id: PLUGIN_ENGINE_DEFAULT_MODEL, displayName: PLUGIN_ENGINE_DEFAULT_MODEL }, ...engine.models];
    for (const model of offeredModels) {
      const efforts = (model.efforts ?? []).filter(isPluginEngineEffort);
      const defaultEffort: string = model.defaultEffort && efforts.includes(model.defaultEffort as PluginEngineEffort)
        ? model.defaultEffort
        : '';
      try {
        admitPluginEngineSwitchTarget(
          { providerId: engine.providerId, model: model.id, ...(defaultEffort ? { effort: defaultEffort } : {}) },
          engines,
          disableOverrides,
        );
      } catch {
        continue;
      }
      pluginChoices.push({
        id: JSON.stringify(['acp', engine.providerId, model.id]),
        route: {
          harness: 'acp',
          providerId: engine.providerId,
          model: model.id,
          effort: defaultEffort,
          fastMode: false,
        },
        efforts,
        supportsFastMode: false,
        supportsUltrafastMode: false,
        engine: engine.name,
        ...(model.displayName && model.displayName !== model.id ? { displayName: model.displayName } : {}),
      });
    }
  }

  const modelGroups = readModelGroupsSafe(ports);
  const discovery = buildAiModelGroupDiscovery(modelGroups, { providers });
  const customChoices: HostModelChoice[] = [];
  for (const summary of discovery.customRoutes) {
    let preview: BotModelRoute | null = null;
    if (ports.previewModelGroup) {
      preview = await ports.previewModelGroup(summary.id).catch(() => null);
      assertCurrent();
    } else {
      const group = modelGroups.routes.find(item => item.id === summary.id && !item.parent);
      const first = group?.candidates.find(candidate => !candidate.off && candidate.agentKind !== 'acp' && !candidate.agentDeviceId);
      if (first) {
        preview = {
          harness: first.agentKind === 'cc' ? 'claude' : first.agentKind === 'codex' ? 'codex' : 'pi',
          providerId: first.providerId,
          model: first.model,
          effort: first.effort ?? group?.effort ?? '',
          fastMode: false,
        };
      }
    }
    if (!preview || preview.agentDeviceId) continue;
    const route = toAppDefaultModelRoute({ ...preview, modelGroup: summary.id });
    customChoices.push({
      id: `${APP_DEFAULT_MODEL_GROUP_ID_PREFIX}${summary.id}`,
      kind: 'custom_route',
      name: summary.name,
      ...(summary.note ? { note: summary.note } : {}),
      models: summary.models,
      strategy: summary.strategy,
      route,
      efforts: [],
      supportsFastMode: false,
      supportsUltrafastMode: false,
      ...(route.harness === 'acp' ? { teammateOnly: true as const } : {}),
    });
  }

  const rawCurrent = defaultChain[0] ? toAppDefaultModelRoute(defaultChain[0]) : null;
  let current = rawCurrent;
  if (rawCurrent?.modelGroup) {
    const matched = findModelGroupRoute(modelGroups, { type: 'route', id: rawCurrent.modelGroup });
    if (matched?.name) current = { ...rawCurrent, modelGroupName: matched.name };
  }

  return { current, available: [...customChoices, ...builtinChoices, ...pluginChoices] };
}

export function createHostCompanionSelfProfileService(
  ports: HostCompanionSelfProfilePorts,
): Pick<BotCapabilityCallbacks, 'canUseSelfProfile' | 'inspect' | 'updateProfile' | 'models'> {
  async function captureTrustedSelfContext(callerSessionId: string, write: boolean) {
    const scope = activeOwnerScopeKey();
    const snapshot = getCurrentDbClientSnapshot();
    const holdGeneration = ports.profileHoldGeneration?.() ?? 0;
    const assertOwnerCurrent = () => {
      if (write) {
        const held = ports.profileHold?.();
        if (held) {
          const refused = holdRefusal(held);
          throw new SelfProfileError(refused.code, refused.message);
        }
        if ((ports.profileHoldGeneration?.() ?? 0) !== holdGeneration) {
          throw new SelfProfileError('PRECONDITION_FAILED', 'Host profile hold state changed.');
        }
      }
      if (
        !ports.current()
        || !scope
        || !snapshot
        || isAppSessionBoundaryPending()
        || getCurrentDbClientSnapshot() !== snapshot
        || activeOwnerScopeKey() !== scope
      ) {
        throw new SelfProfileError('OWNER_SCOPE_CHANGED', '账号正在切换，请重试。');
      }
      if (ports.isCallerBlocked(callerSessionId)) {
        throw new SelfProfileError('PERMISSION_DENIED', '当前会话无权读取或修改伙伴资料。');
      }
    };
    assertOwnerCurrent();
    const [row] = await snapshot!.client.drizzle
      .select({
        botId: botProfiles.id,
        displayName: botProfiles.displayName,
        avatar: botProfiles.avatar,
        description: botProfiles.description,
        identitySource: botProfileVersions.identitySource,
        version: botProfiles.currentVersion,
        profileStatus: botProfiles.status,
        hiddenAt: botProfiles.hiddenAt,
        canonicalSessionId: botProfiles.canonicalSessionId,
        role: botSessionLinks.role,
        archivedAt: botSessionLinks.archivedAt,
        sessionStatus: sessions.status,
        source: sessions.source,
        workingDir: sessions.workingDir,
        remoteHostId: sessions.remoteHostId,
        permissionMode: sessions.permissionMode,
        config: botProfileVersions.capabilitiesJson,
      })
      .from(botSessionLinks)
      .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
      .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
      .innerJoin(
        botProfileVersions,
        and(
          eq(botProfileVersions.botId, botProfiles.id),
          eq(botProfileVersions.version, botProfiles.currentVersion),
        ),
      )
      .where(eq(botSessionLinks.sessionId, callerSessionId))
      .limit(1);
    assertOwnerCurrent();
    if (
      !row
      || row.source !== 'bot'
      || row.role !== 'canonical'
      || row.canonicalSessionId !== callerSessionId
      || row.archivedAt !== null
      || row.sessionStatus !== 'active'
      || row.remoteHostId !== null
      || row.profileStatus !== 'active'
      || row.hiddenAt !== null
    ) {
      throw new SelfProfileError('PERMISSION_DENIED', '只有当前伙伴自己的主对话可以读取或修改资料。');
    }
    if (isCompanionShadowed(row.botId)) {
      throw new SelfProfileError('HOME_CONFLICT', '该伙伴当前主力电脑在另一台设备，请在其主力电脑上修改。');
    }
    const config = normalizeBotToolCapabilities(parseJson(row.config));
    return {
      ...row,
      config,
      snapshot: snapshot!,
      userDataDir: ownerScopedUserDataPath(),
      assertOwnerCurrent: () => {
        assertOwnerCurrent();
        if (isCompanionShadowed(row.botId)) {
          throw new SelfProfileError('HOME_CONFLICT', '该伙伴当前主力电脑在另一台设备，请在其主力电脑上修改。');
        }
      },
    };
  }

  function verifyTrustedSelfCallerRowSync(
    dbHandle: Database.Database | undefined,
    snapshot: NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>,
    expected: {
      callerSessionId: string;
      botId: string;
      version: number;
      avatar?: string;
    },
  ): void {
    const readRow = (rawDb: Database.Database) => rawDb
      .prepare(
        `SELECT
           bp.id AS botId,
           bp.status AS profileStatus,
           bp.hidden_at AS hiddenAt,
           bp.current_version AS version,
           bp.avatar AS avatar,
           bp.canonical_session_id AS canonicalSessionId,
           bsl.role AS role,
           bsl.archived_at AS archivedAt,
           s.status AS sessionStatus,
           s.source AS source,
           s.remote_host_id AS remoteHostId
         FROM bot_session_links bsl
         INNER JOIN sessions s ON s.id = bsl.session_id
         INNER JOIN bot_profiles bp ON bp.id = bsl.bot_id
         INNER JOIN bot_profile_versions bpv ON bpv.bot_id = bp.id AND bpv.version = bp.current_version
         WHERE bsl.session_id = ?
         LIMIT 1`,
      )
      .get(expected.callerSessionId) as {
        botId: string;
        profileStatus: string;
        hiddenAt: number | null;
        version: number;
        avatar: string;
        canonicalSessionId: string | null;
        role: string;
        archivedAt: number | null;
        sessionStatus: string;
        source: string;
        remoteHostId: string | null;
      } | undefined;
    const row = dbHandle
      ? readRow(dbHandle)
      : snapshot.client.withMemberDatabase
        ? snapshot.client.withMemberDatabase(readRow)
        : snapshot.client.drizzle
            .select({
              botId: botProfiles.id,
              profileStatus: botProfiles.status,
              hiddenAt: botProfiles.hiddenAt,
              version: botProfiles.currentVersion,
              avatar: botProfiles.avatar,
              canonicalSessionId: botProfiles.canonicalSessionId,
              role: botSessionLinks.role,
              archivedAt: botSessionLinks.archivedAt,
              sessionStatus: sessions.status,
              source: sessions.source,
              remoteHostId: sessions.remoteHostId,
            })
            .from(botSessionLinks)
            .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
            .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
            .innerJoin(
              botProfileVersions,
              and(
                eq(botProfileVersions.botId, botProfiles.id),
                eq(botProfileVersions.version, botProfiles.currentVersion),
              ),
            )
            .where(eq(botSessionLinks.sessionId, expected.callerSessionId))
            .limit(1)
            .all()[0];
    if (
      !row
      || row.botId !== expected.botId
      || row.source !== 'bot'
      || row.role !== 'canonical'
      || row.canonicalSessionId !== expected.callerSessionId
      || row.archivedAt !== null
      || row.sessionStatus !== 'active'
      || row.remoteHostId !== null
      || row.profileStatus !== 'active'
      || row.hiddenAt !== null
    ) {
      throw new SelfProfileError('PERMISSION_DENIED', '当前伙伴主对话状态已变化，无法修改资料。');
    }
    if (row.version !== expected.version) {
      throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', '伙伴资料版本已变化，请重新读取 get_teammate_state 后重试');
    }
    if (expected.avatar !== undefined && row.avatar !== expected.avatar) {
      throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', '伙伴头像已变化，请重新读取 get_teammate_state 后重试');
    }
  }

  async function resolveModelSelections(
    selections: ReadonlyArray<{ id: string; effort?: string; fastMode?: boolean | 'ultrafast' }>,
    assertStillValid: () => void,
  ): Promise<BotModelRoute[]> {
    if (!selections.length || selections.length > 5) {
      throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', '模型配置无效');
    }
    const { available } = await listLocalModelChoices(ports, assertStillValid);
    assertStillValid();
    const seen = new Set<string>();
    const selectedRoutes: BotModelRoute[] = [];
    for (const selection of selections) {
      if (!selection.id.startsWith(APP_DEFAULT_MODEL_GROUP_ID_PREFIX) && !parseLocalModelChoiceId(selection.id)) {
        throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', '所选模型不可用，请重新查询 get_app_default_model');
      }
      const choice = available.find(item => item.id === selection.id);
      if (
        !choice
        || seen.has(selection.id)
        || (selection.fastMode && (!choice.supportsFastMode || (selection.fastMode === 'ultrafast' && !choice.supportsUltrafastMode)))
      ) {
        throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', '所选模型或 Fast 档位不可用，请重新查询 get_app_default_model');
      }
      const effortError = savedModelChoiceEffortError(choice, selection.effort);
      if (effortError) {
        throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', effortError);
      }
      if (selection.id.startsWith(APP_DEFAULT_MODEL_GROUP_ID_PREFIX)) {
        const groupId = selection.id.slice(APP_DEFAULT_MODEL_GROUP_ID_PREFIX.length);
        const liveGroups = readModelGroupsSafe(ports);
        if (!liveGroups.routes.some(group => group.id === groupId)) {
          throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', '所选模型组已停用或删除，请重新查询 get_app_default_model');
        }
        const livePreview = ports.previewModelGroup
          ? await ports.previewModelGroup(groupId).catch(() => null)
          : null;
        assertStillValid();
        if (!livePreview) {
          throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', '所选模型组当前不可用，请重新查询 get_app_default_model');
        }
      }
      seen.add(selection.id);
      selectedRoutes.push({
        ...choice.route,
        ...(selection.effort !== undefined ? { effort: selection.effort } : {}),
        ...(selection.fastMode !== undefined ? { fastMode: choice.route.harness === 'acp' ? false : selection.fastMode } : {}),
      });
    }
    const parsed = parseRemoteBotModelChain(selectedRoutes);
    if (!parsed) {
      throw new SelfProfileError('BOT_PROFILE_UPDATE_FAILED', '模型配置无效');
    }
    return parsed;
  }

  async function ownProject(
    ctx: Awaited<ReturnType<typeof captureTrustedSelfContext>>,
    callerSessionId: string,
  ): Promise<string> {
    if (ctx.canonicalSessionId !== callerSessionId || ctx.remoteHostId || !readBotProjectMode(ctx.config)) {
      throw new SelfProfileError('PROJECT_UNAVAILABLE', '当前伙伴未启用本机项目目录。');
    }
    const root = await realpath(ctx.userDataDir);
    const workspace = teammateWorkspaceDir(root, ctx.botId);
    if (await realpath(workspace) !== workspace) {
      throw new SelfProfileError('PROJECT_UNAVAILABLE', '当前伙伴项目目录不可用。');
    }
    ctx.assertOwnerCurrent();
    return workspace;
  }

  async function readProjectJson(workspace: string): Promise<unknown> {
    const raw = await readBoundedFileNoFollow(path.join(workspace, '.cindy', 'settings', 'profile.json'), 128 * 1024, {
      containWithin: workspace,
      nonBlocking: true,
      rejectHardLinks: true,
      verifyContentStability: true,
    });
    try {
      return JSON.parse(raw?.toString('utf8') ?? 'null') as unknown;
    } catch {
      return null;
    }
  }

  return {
    async canUseSelfProfile(callerSessionId: string): Promise<boolean> {
      try {
        if (!callerSessionId || !ports.current() || isAppSessionBoundaryPending()) return false;
        const snapshot = getCurrentDbClientSnapshot();
        if (!snapshot || !activeOwnerScopeKey()) return false;
        const [row] = await snapshot.client.drizzle
          .select({
            profileStatus: botProfiles.status,
            hiddenAt: botProfiles.hiddenAt,
            canonicalSessionId: botProfiles.canonicalSessionId,
            role: botSessionLinks.role,
            archivedAt: botSessionLinks.archivedAt,
            sessionStatus: sessions.status,
            source: sessions.source,
            remoteHostId: sessions.remoteHostId,
          })
          .from(botSessionLinks)
          .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
          .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
          .where(eq(botSessionLinks.sessionId, callerSessionId))
          .limit(1);
        return Boolean(
          row
          && row.source === 'bot'
          && row.role === 'canonical'
          && row.canonicalSessionId === callerSessionId
          && row.archivedAt === null
          && row.sessionStatus === 'active'
          && row.remoteHostId === null
          && row.profileStatus === 'active'
          && row.hiddenAt === null,
        );
      } catch {
        return false;
      }
    },

    async models({ callerSessionId, agentDeviceId }) {
      try {
        if (!callerSessionId) {
          return { ok: false as const, errorCode: 'NOT_A_BOT_SESSION', message: '当前调用未绑定伙伴任务' };
        }
        const ctx = await captureTrustedSelfContext(callerSessionId, false);
        const requestedRemote = normalizeRequestedDeviceId(agentDeviceId, ports.selfDeviceId?.() ?? null);
        if (requestedRemote) {
          return {
            ok: false as const,
            errorCode: 'UNSUPPORTED_CAPABILITY',
            message: '无头 Host 暂不支持通过 get_app_default_model 查询远程设备的模型目录。',
          };
        }
        const selection = await listLocalModelChoices(ports, ctx.assertOwnerCurrent);
        ctx.assertOwnerCurrent();
        return {
          ok: true as const,
          current: selection.current,
          location: null,
          available: selection.available,
        };
      } catch (error) {
        if (error instanceof SelfProfileError) {
          return { ok: false as const, errorCode: error.errorCode, message: error.message };
        }
        return { ok: false as const, errorCode: 'MODEL_SETTINGS_UNAVAILABLE', message: '无法读取当前可用模型列表' };
      }
    },

    async inspect({ callerSessionId }) {
      try {
        const ctx = await captureTrustedSelfContext(callerSessionId, false);
        const explicit = readExplicitBotModelChain(ctx.config);
        const rawCandidates = await ports.readEffectiveBotModelChain(ctx.config);
        ctx.assertOwnerCurrent();
        const modelGroups = readModelGroupsSafe(ports);
        const candidates = rawCandidates.map(candidate => {
          if (!candidate.modelGroup) return candidate;
          const matched = findModelGroupRoute(modelGroups, { type: 'route', id: candidate.modelGroup });
          return matched?.name ? { ...candidate, modelGroupName: matched.name } : candidate;
        });
        const turnInput = ports.readTurnInput(callerSessionId);
        const ownerInput = turnInput?.ownerInput === true;
        const conversations: BotControlState['conversations'] = {
          scope: 'local',
          teammateId: ctx.botId,
          connections: [],
          connectionsAvailable: false,
          guidance: 'Recall a topic with search_chat_history(query, teammate_id=teammateId), without a workdir or creation-date filter. list_sessions(teammate_id=teammateId, time_field=activity) includes old active, archived and topic/channel chats. Read matching originals with get_chat_history. If no match, existing account-history permission permits a bounded topic search without teammate_id for unlinked legacy records; report companion=null as unverified ownership, never infer it from a current connection, name or directory. device=all queries online authorized computers; unavailable/older devices and capped results are incomplete coverage.',
        };
        const state: BotControlState = {
          conversations,
          settings: {
            directory: readBotProjectMode(ctx.config) ? '.cindy/settings' : null,
            device: hostname(),
            permissionMode: ctx.permissionMode,
            permissionAuthority: 'host' as const,
          },
          profile: {
            id: ctx.botId,
            name: ctx.displayName,
            description: ctx.description,
            identitySource: ctx.identitySource,
            version: ctx.version,
            avatar: ctx.avatar,
            ...(ownerInput
              ? { userContextSource: typeof ctx.config.userContextSource === 'string' ? ctx.config.userContextSource : '' }
              : {}),
          },
          session: { id: callerSessionId, workingDir: ctx.workingDir, remoteHostId: ctx.remoteHostId },
          model: { source: explicit === null ? 'default' : 'override', candidates },
          memory: { enabled: ctx.config.memory !== false, scope: 'self' },
          references: {
            skills: strings(ctx.config.skills),
            mcpServers: strings(ctx.config.mcpServers),
            toolsets: strings(ctx.config.toolsets),
          },
        };
        return { ok: true as const, state };
      } catch (error) {
        if (error instanceof SelfProfileError) {
          return { ok: false as const, errorCode: error.errorCode, message: error.message };
        }
        return { ok: false as const, errorCode: 'BOT_STATE_UNAVAILABLE', message: '无法读取当前伙伴状态，请稍后重试' };
      }
    },

    async updateProfile(rawInput) {
      try {
        const settings = ports.settings();
        if (!settings) {
          return { ok: false as const, errorCode: 'HOST_NOT_READY', message: '伙伴资料服务尚未就绪，请稍后重试。' };
        }
        const ctx = await captureTrustedSelfContext(rawInput.callerSessionId, true);
        const capturedTurn = ports.readTurnInput(rawInput.callerSessionId);
        if (
          !capturedTurn
          || capturedTurn.ownerInput !== true
          || capturedTurn.permission?.planModeEnabled === true
          || capturedTurn.permission?.permissionMode === 'plan'
        ) {
          return {
            ok: false as const,
            errorCode: 'PERMISSION_DENIED',
            message: '仅可在用户直接发起的非计划模式主对话中修改伙伴资料。',
          };
        }
        const assertWriteStillValid = () => {
          ctx.assertOwnerCurrent();
          const latest = ports.readTurnInput(rawInput.callerSessionId);
          if (
            !latest
            || latest.ownerInput !== true
            || latest.key !== capturedTurn.key
            || latest.boundary !== capturedTurn.boundary
            || latest.permission?.planModeEnabled === true
            || latest.permission?.permissionMode === 'plan'
            || latest.permission?.isCurrent?.() === false
          ) {
            throw new SelfProfileError('TASK_ACTION_AUTHORIZATION_EXPIRED', '当前对话轮次或权限状态已变化，请重新确认后重试。');
          }
        };
        assertWriteStillValid();

        if (ctx.version !== rawInput.expectedVersion) {
          return {
            ok: false as const,
            errorCode: 'BOT_PROFILE_UPDATE_FAILED',
            message: '伙伴资料版本已变化，请重新读取 get_teammate_state 后重试',
          };
        }

        let input = rawInput;
        const fromProject = rawInput.fromProject === true;
        if (fromProject) {
          const workspace = await ownProject(ctx, rawInput.callerSessionId);
          const parsed = teammateProfilePatch.safeParse(await readProjectJson(workspace));
          assertWriteStillValid();
          if (!parsed.success || parsed.data.expectedVersion !== ctx.version || Object.keys(parsed.data).length < 2) {
            return {
              ok: false as const,
              errorCode: 'INVALID_PROJECT_SETTINGS',
              message: '请核对 profile.json 中的字段和伙伴资料版本',
            };
          }
          input = { callerSessionId: rawInput.callerSessionId, ...parsed.data };
        }

        let avatarImage: { buffer: Buffer; mimeType: string } | null = null;
        if (input.avatar !== undefined || input.avatarFile !== undefined || input.expectedAvatar !== undefined) {
          if (input.expectedAvatar !== ctx.avatar || (input.avatar === undefined) === (input.avatarFile === undefined)) {
            return {
              ok: false as const,
              errorCode: 'BOT_PROFILE_UPDATE_FAILED',
              message: '伙伴头像已变化或参数不完整，请重新读取 get_teammate_state 后重试',
            };
          }
          if (input.avatarFile) {
            if (Object.keys(input).length !== 4) {
              return {
                ok: false as const,
                errorCode: 'BOT_PROFILE_UPDATE_FAILED',
                message: '头像文件需单独提交，不能与其他资料字段同时修改',
              };
            }
            const workspace = await ownProject(ctx, rawInput.callerSessionId);
            const bytes = await readBoundedFileNoFollow(
              path.join(workspace, '.cindy', 'settings', input.avatarFile),
              BOT_AVATAR_MAX_BYTES,
              { containWithin: workspace, nonBlocking: true, rejectHardLinks: true, verifyContentStability: true },
            );
            assertWriteStillValid();
            if (!bytes) {
              return {
                ok: false as const,
                errorCode: 'BOT_PROFILE_UPDATE_FAILED',
                message: '头像文件不存在、超过大小限制或包含不安全链接',
              };
            }
            avatarImage = { buffer: bytes, mimeType: validateBotAvatarBuffer(bytes) };
          }
        }

        let modelChain: BotModelRoute[] | null | undefined;
        let confirmedModelSelections: ReadonlyArray<{ id: string; effort?: string; fastMode?: boolean | 'ultrafast' }> | null = null;
        if (input.modelChain === null) {
          modelChain = null;
        } else if (input.modelChain !== undefined) {
          confirmedModelSelections = input.modelChain;
          modelChain = await resolveModelSelections(input.modelChain, assertWriteStillValid);
        }

        const expectedAvatarAtCommit = input.avatar !== undefined || input.avatarFile !== undefined
          ? input.expectedAvatar
          : undefined;
        const assertCommitReady = (rawDb?: Database.Database) => {
          assertWriteStillValid();
          verifyTrustedSelfCallerRowSync(rawDb, ctx.snapshot, {
            callerSessionId: rawInput.callerSessionId,
            botId: ctx.botId,
            version: input.expectedVersion,
            ...(expectedAvatarAtCommit !== undefined ? { avatar: expectedAvatarAtCommit } : {}),
          });
        };

        assertCommitReady();
        const confirmationInput: Record<string, unknown> = {
          expectedVersion: input.expectedVersion,
          ...(fromProject ? { fromProject: true } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.identitySource !== undefined ? { identitySource: input.identitySource } : {}),
          ...(input.userContextSource !== undefined ? { userContextSource: input.userContextSource } : {}),
          ...(input.avatar !== undefined ? { avatar: input.avatar, expectedAvatar: input.expectedAvatar } : {}),
          ...(input.avatarFile !== undefined ? { avatarFile: input.avatarFile, expectedAvatar: input.expectedAvatar } : {}),
          ...(input.modelChain !== undefined ? { modelChain: input.modelChain } : {}),
        };
        const confirmed = await ports.confirmUpdate(rawInput.callerSessionId, confirmationInput);
        if (!confirmed) {
          return { ok: false as const, errorCode: 'USER_CANCELLED', message: '用户取消了伙伴资料修改。' };
        }
        assertCommitReady();

        if (avatarImage) {
          await settings.setAvatarImage(
            ctx.botId,
            avatarImage,
            input.expectedVersion,
            input.expectedAvatar,
            ctx.assertOwnerCurrent,
            {
              assertBeforeCommit: assertCommitReady,
              skipReadBack: true,
            },
          );
          return { ok: true as const, effective: 'next-turn' as const };
        }

        const profileUpdateInput: Record<string, unknown> = {
          id: ctx.botId,
          ...(modelChain !== undefined ? { acceptSavedModelSelectionVersion: input.expectedVersion } : {}),
          ...(input.avatar !== undefined ? { avatar: input.avatar, expectedAvatar: input.expectedAvatar } : {}),
          ...(input.userContextSource !== undefined ? { userContextSource: input.userContextSource } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.description !== undefined ? { description: input.description } : {}),
          ...(input.identitySource !== undefined ? { identitySource: input.identitySource } : {}),
          ...(modelChain !== undefined ? { capabilities: { modelChainOverride: modelChain, modelOverride: null } } : {}),
        };
        await settings.updateProfile(
          profileUpdateInput,
          input.expectedVersion,
          ctx.assertOwnerCurrent,
          {
            assertBeforeCommit: assertCommitReady,
            skipReadBack: true,
            ...(confirmedModelSelections
              ? {
                  beforeWrite: async () => {
                    const revalidated = await resolveModelSelections(confirmedModelSelections!, () => assertCommitReady());
                    profileUpdateInput.capabilities = { modelChainOverride: revalidated, modelOverride: null };
                  },
                }
              : {}),
          },
        );
        return { ok: true as const, effective: 'next-turn' as const };
      } catch (error) {
        if (error instanceof SelfProfileError) {
          return { ok: false as const, errorCode: error.errorCode, message: error.message };
        }
        return {
          ok: false as const,
          errorCode: 'BOT_PROFILE_UPDATE_FAILED',
          message: '伙伴资料已变化，或所选模型及档位不可用；请重新读取伙伴状态和可用型号后重试',
        };
      }
    },
  };
}
