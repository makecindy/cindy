import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botDmThreadVisibleAuthoritySql, type BotDmThreadAuthority } from '../../../desktop/src/main/localDb/botDmThreadAuthorityCore.js';
import { ensureDmThread, listDmThreads } from '../../../desktop/src/main/localDb/botDmThreadOperationsCore.js';
import type { readBotProfileProjection } from '../../../desktop/src/main/localDb/ipc/botDirectoryCore.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { createBotPermissionSync } from '../../../desktop/src/main/maker-ipc/botPermissionSyncCore.js';
import { requireBoundedString, requireObject, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderView } from '@cindy/model-providers';
import { readExplicitBotModelChain, type createBotModelChainStore } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import { createHostBotDirectory } from '../agent/bot-directory.js';
import { hasProviderDependentAutoRoute } from '../agent/bot-model-projection.js';
import { isProviderProjectionBoundaryError } from '../agent/provider-config.js';
import type { HostIpcBinding, HostIpcHandlerContext, ResultFields } from './index.js';
import { MODEL_ROUTE_FIELDS } from './bot-im-settings.js';

type Directory = ReturnType<typeof createHostBotDirectory>;
type Profile = Omit<Awaited<ReturnType<Directory['list']>>[number], 'dmThreadsSupported'>;
type Scope = Awaited<ReturnType<Directory['followScopes']>>[number];
type Session = Awaited<ReturnType<typeof readBotProfileProjection>>['sessions'][number];
type WireFields<T> = { [K in keyof T]-?: undefined extends T[K] ? 'optional' : 'required' };

export interface BotProfilesDeps {
  botDirectory: Pick<Directory, 'get' | 'list' | 'followScopes'>;
}

export function createHostBotProfiles(ports: Omit<Parameters<typeof createHostBotDirectory>[0], 'modelProjection' | 'readEffectiveBotModelChain'> & {
  readEffectiveBotModelChain: ReturnType<typeof createBotModelChainStore>['readEffectiveBotModelChain'];
  warnProviderProjection(error: unknown): void;
}): Directory {
  return createHostBotDirectory({
    ...ports,
    async modelProjection(config, { readProviders }) {
      const explicit = readExplicitBotModelChain(config);
      if (explicit && !explicit[0]?.modelGroup && !hasProviderDependentAutoRoute(explicit)) return explicit;
      let providers: ProviderView[] = [];
      try {
        providers = await readProviders();
      } catch (error) {
        if (isProviderProjectionBoundaryError(error)) throw error;
        ports.warnProviderProjection(error);
      }
      return ports.readEffectiveBotModelChain(config, { providers });
    },
  });
}

type ShapeTable = Readonly<Record<string, Readonly<Record<string, 'optional' | 'required'>>>>;

const withResultPrefix = (fields: ShapeTable, prefix: string): ShapeTable => Object.fromEntries(
  Object.entries(fields).map(([key, value]) => [prefix + key.slice('result[]'.length), value]),
);

const PROFILE_RESULT_FIELDS = {
  'result[]': {
    id: 'required', name: 'required', description: 'required', identitySource: 'required',
    userContextSource: 'required', gender: 'optional', invitation: 'optional', avatar: 'required',
    avatarColor: 'required', enabled: 'required', hiddenAt: 'required', pinnedAt: 'required',
    failureReason: 'required', needsAttention: 'required', status: 'required', templateId: 'optional',
    currentVersion: 'required', canonicalSessionId: 'optional', homeDir: 'required',
    lastMessagePreview: 'required', lastMessageAt: 'required', lastMessageRole: 'required', unreadCount: 'required',
    unreadMessageIds: 'optional', unreadMessageTimes: 'optional',
    inboxSnooze: 'optional', createdAt: 'required', updatedAt: 'required', skills: 'required',
    capabilities: 'required', sessions: 'required',
  } satisfies WireFields<Profile>,
  'result[].invitation': {
    stage: 'required', avatarSkipped: 'optional', avatarRequested: 'optional',
  } satisfies ResultFields<NonNullable<Profile['invitation']>>,
  'result[].inboxSnooze': {
    snoozedUntil: 'required', snoozedAt: 'required', userSendAt: 'required',
  } satisfies ResultFields<NonNullable<Profile['inboxSnooze']>>,
  'result[].capabilities': {
    model: 'required', modelOverride: 'required', providerId: 'optional', effort: 'required',
    fastMode: 'required', harness: 'required', modelChain: 'required', modelChainOverride: 'required',
    skillMode: 'required', skillsExcluded: 'required', toolsetMode: 'required', toolsets: 'required',
    mcpMode: 'required', mcpServers: 'required', mcpServerNames: 'optional', memory: 'required',
    permissions: 'required', inputHandoff: 'optional', allowSchedulerFollow: 'optional', projectMode: 'optional',
  } satisfies WireFields<Profile['capabilities']>,
  'result[].capabilities.modelOverride': {
    model: 'required', providerId: 'required', effort: 'required', fastMode: 'required',
  } satisfies ResultFields<NonNullable<Profile['capabilities']['modelOverride']>>,
  'result[].capabilities.modelChain[]': MODEL_ROUTE_FIELDS,
  'result[].capabilities.modelChainOverride[]': MODEL_ROUTE_FIELDS,
  'result[].sessions[]': {
    id: 'required', title: 'required', kind: 'required', updatedAt: 'required', status: 'required',
    threadLinkArchived: 'optional', unreadCount: 'optional', unreadMessageIds: 'optional',
    unreadMessageTimes: 'optional', lastMessageAt: 'optional', lastMessagePreview: 'optional',
    role: 'required', groupId: 'optional', threadRoot: 'optional', profileVersion: 'required', runtimeSnapshot: 'optional',
  } satisfies WireFields<Session>,
  'result[].sessions[].threadRoot': {
    rootSessionId: 'required', rootClientId: 'required',
  } satisfies ResultFields<NonNullable<Session['threadRoot']>>,
  'result[].sessions[].runtimeSnapshot': {
    profileVersion: 'required', agentKind: 'required', status: 'required', preparedAt: 'required',
    appliedAt: 'optional', failedAt: 'optional', failure: 'optional', configured: 'required', resolved: 'required',
  } satisfies WireFields<NonNullable<Session['runtimeSnapshot']>>,
} as const;

function legacyProfile<T extends { unreadMessageIds?: unknown; unreadMessageTimes?: unknown }>(
  { unreadMessageIds: _ids, unreadMessageTimes: _times, ...profile }: T,
) {
  return profile;
}

const {
  threadLinkArchived: _archived, unreadCount: _count, lastMessageAt: _at, lastMessagePreview: _preview,
  ...sessionFields
} = legacyProfile(PROFILE_RESULT_FIELDS['result[].sessions[]']);
const legacyFields = {
  ...PROFILE_RESULT_FIELDS,
  'result[]': legacyProfile(PROFILE_RESULT_FIELDS['result[]']),
  'result[].sessions[]': sessionFields,
};

export const BOT_PROFILES_RESULT_FIELDS = {
  'local-db:bots:get': withResultPrefix(legacyFields, 'result'),
  'local-db:bots:list': legacyFields,
  'local-db:bots:get:v2': withResultPrefix(PROFILE_RESULT_FIELDS, 'result'),
  'local-db:bots:list:v2': PROFILE_RESULT_FIELDS,
  'local-db:bots:workbench:follow-scopes': {
    'result[]': {
      botId: 'required', directories: 'required', sessionIds: 'required', delegatedSessionIds: 'required',
    } satisfies ResultFields<Scope>,
  },
} as const;

export function botProfilesIpcBindings(deps: BotProfilesDeps): Record<string, HostIpcBinding> {
  const get = async (botId: unknown, ctx: HostIpcHandlerContext) => {
    const { dmThreadsSupported: _capability, ...profile } = await deps.botDirectory.get(botId, ctx);
    return profile;
  };
  const list = async (body: unknown, ctx: HostIpcHandlerContext) => (await deps.botDirectory.list(body, ctx))
    .map(({ dmThreadsSupported: _capability, ...profile }) => profile);
  return {
    'local-db:bots:get': async ([id], ctx) => legacyProfile(await get(id, ctx)),
    'local-db:bots:list': async ([body], ctx) => (await list(body, ctx)).map(legacyProfile),
    'local-db:bots:get:v2': ([id], ctx) => get(id, ctx),
    'local-db:bots:list:v2': ([body], ctx) => list(body, ctx),
    'local-db:bots:workbench:follow-scopes': (_args, ctx) => deps.botDirectory.followScopes(ctx),
  };
}

export function createBotProfilesWebReads(deps: BotProfilesDeps & { owner(): HostIpcOwnerStamp }) {
  const context = () => ({ caller: 'local' as const, owner: deps.owner(), signal: new AbortController().signal });
  return {
    async list(body: unknown): Promise<Profile[]> {
      return (await deps.botDirectory.list(body, context())).map(({ dmThreadsSupported: _capability, ...profile }) => profile);
    },
    async get(botId: unknown): Promise<Profile> {
      const { dmThreadsSupported: _capability, ...profile } = await deps.botDirectory.get(botId, context());
      return profile;
    },
  };
}

export function createBotProfilesDeviceLinkBindings(deps: BotProfilesDeps & {
  captureWrite(): () => void;
  captureHome(botId: string): Promise<(() => void) | null>;
  createPorts(guard: () => void): Pick<Parameters<typeof ensureDmThread>[0],
    'readPrimaryRoute' | 'onCreated' | 'userDataDir'> & ReturnType<typeof createBotPermissionSync>;
  isTurnRunning(id: string): boolean;
}) {
  async function rootScope(raw: unknown, check: () => void) {
    const body = requireObject(raw);
    const botId = requireBoundedString(body.botId, 'botId', 128);
    const rootSessionId = requireBoundedString(body.rootSessionId, 'rootSessionId', 128);
    const owner = getCurrentDbClientSnapshot();
    if (!owner) throwIpcError('PRECONDITION_FAILED', 'Companion database unavailable');
    const assertCurrent = () => {
      check();
      if (owner !== getCurrentDbClientSnapshot() || isAppSessionBoundaryPending())
        throwIpcError('PRECONDITION_FAILED', 'Companion account changed');
    };
    const read = async () => {
      assertCurrent();
      const authority = await owner.client.queryOne<BotDmThreadAuthority>(botDmThreadVisibleAuthoritySql, [rootSessionId]);
      const profile = await owner.client.queryOne<{ hiddenAt: number | null; status: string }>(
        'SELECT hidden_at AS hiddenAt, status FROM bot_profiles WHERE id = ?', [botId]);
      assertCurrent();
      if (!authority || authority.botId !== botId || authority.rootSessionId !== rootSessionId || !profile || !isBotVisibleRemotely(profile))
        throwIpcError('NOT_FOUND', 'Private conversation unavailable');
      return authority;
    };
    const authority = await read();
    return { client: owner.client, body, botId, rootSessionId, authority, assertCurrent, async validate() {
      if ((await read()).clearedAt !== authority.clearedAt) throwIpcError('PRECONDITION_FAILED', 'Private conversation changed');
    } };
  }
  const context = () => ({ caller: 'local' as const, owner: getActiveDataOwnerPushStamp(), signal: new AbortController().signal });
  const remoteProfile = ({ id, name, description, avatar, avatarColor, status, currentVersion, canonicalSessionId, dmThreadsSupported, sessions }:
    Awaited<ReturnType<Directory['get']>>) => ({
    id, name, description, avatar, avatarColor, status, currentVersion, canonicalSessionId, dmThreadsSupported,
    sessions: sessions.filter(session => ['canonical', 'history', 'thread'].includes(session.role) && session.status !== 'deleted')
      .map(({ id, role, status, threadRoot }) => ({ id, role, status, ...(threadRoot ? { threadRoot } : {}) })),
  });
  return {
    'local-db:bots:get': async ([id]: unknown[], check: () => void) => {
      check();
      const profile = await deps.botDirectory.get(requireBoundedString(id, 'botId', 128), context());
      check();
      if (!isBotVisibleRemotely(profile)) throwIpcError('NOT_FOUND', 'Companion unavailable');
      return remoteProfile(profile);
    },
    'local-db:bots:list': async ([raw]: unknown[], check: () => void) => {
      check();
      const profiles = await deps.botDirectory.list(raw, context());
      check();
      return profiles.filter(isBotVisibleRemotely).map(remoteProfile);
    },
    'local-db:bots:dm-thread:list': async ([raw]: unknown[], check: () => void) => {
      const scope = await rootScope(raw, check);
      const result = await listDmThreads({ ...scope, assertDeliveryCurrent: scope.assertCurrent,
        isTurnRunning: deps.isTurnRunning, flushAssistantSamplingMetadata: async () => true,
      }, scope.botId, scope.rootSessionId);
      await scope.validate();
      return result;
    },
    'local-db:bots:dm-thread:ensure': async ([raw]: unknown[], check: () => void) => {
      const write = deps.captureWrite();
      const scope = await rootScope(raw, () => { check(); write(); });
      const home = await deps.captureHome(scope.botId);
      if (!home) throwIpcError('UNSUPPORTED_CAPABILITY', 'Companion unavailable on this computer');
      const guard = () => { scope.assertCurrent(); home(); };
      const rootClientId = requireBoundedString(scope.body.rootClientId, 'rootClientId', 256);
      guard();
      const result = await ensureDmThread({ ...scope, ...deps.createPorts(guard), guard, assertCurrent: guard,
        assertDeliveryCurrent: scope.assertCurrent,
      }, { botId: scope.botId, rootSessionId: scope.rootSessionId, rootClientId,
        caller: { sessionId: scope.rootSessionId, clearedAt: scope.authority.clearedAt }, });
      await scope.validate();
      return result;
    },
  };
}
