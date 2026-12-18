import type { ProviderView } from '@cindy/model-providers';
import { readExplicitBotModelChain, type createBotModelChainStore } from '../../../desktop/src/main/maker-host/bot-model-chain-settingsCore.js';
import { createHostBotDirectory } from '../agent/bot-directory.js';
import { hasProviderDependentAutoRoute } from '../agent/bot-model-projection.js';
import { isProviderProjectionBoundaryError } from '../agent/provider-config.js';
import type { HostIpcBinding, ResultFields } from './index.js';
import { MODEL_ROUTE_FIELDS } from './bot-im-settings.js';

type Directory = ReturnType<typeof createHostBotDirectory>;
type Profile = Awaited<ReturnType<Directory['list']>>[number];
type Scope = Awaited<ReturnType<Directory['followScopes']>>[number];
type ScopeV2 = Awaited<ReturnType<Directory['followScopesV2']>>[number];
type Session = Profile['sessions'][number];
type WireFields<T> = { [K in keyof T]-?: undefined extends T[K] ? 'optional' : 'required' };

export interface BotProfilesDeps {
  botDirectory: Pick<Directory, 'get' | 'list' | 'followScopes' | 'followScopesV2'>;
}

export function createHostBotProfiles(ports: Omit<Parameters<typeof createHostBotDirectory>[0], 'modelProjection' | 'readEffectiveBotModelChain'> & {
  readEffectiveBotModelChain: ReturnType<typeof createBotModelChainStore>['readEffectiveBotModelChain'];
  warnProviderProjection(error: unknown): void;
}): Directory {
  return createHostBotDirectory({
    ...ports,
    async modelProjection(config, { readProviders }) {
      const explicit = readExplicitBotModelChain(config);
      if (explicit !== null && !hasProviderDependentAutoRoute(explicit)) return explicit;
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

export const BOT_PROFILES_RESULT_FIELDS = {
  'local-db:bots:get': withResultPrefix(PROFILE_RESULT_FIELDS, 'result'),
  'local-db:bots:list': PROFILE_RESULT_FIELDS,
  'local-db:bots:workbench:follow-scopes': {
    'result[]': {
      botId: 'required', directories: 'required', sessionIds: 'required', delegatedSessionIds: 'required',
    } satisfies ResultFields<Scope>,
  },
  'local-db:bots:workbench:follow-scopes:v2': {
    'result[]': {
      botId: 'required', directories: 'required', sessionIds: 'required', delegatedSessionIds: 'required', attachedSessionIds: 'required',
    } satisfies ResultFields<ScopeV2>,
  },
} as const;

export function botProfilesIpcBindings(deps: BotProfilesDeps): Record<string, HostIpcBinding> {
  return {
    'local-db:bots:get': ([botId], ctx) => deps.botDirectory.get(botId, ctx),
    'local-db:bots:list': ([body], ctx) => deps.botDirectory.list(body, ctx),
    'local-db:bots:workbench:follow-scopes': (_args, ctx) => deps.botDirectory.followScopes(ctx),
    'local-db:bots:workbench:follow-scopes:v2': (_args, ctx) => deps.botDirectory.followScopesV2(ctx),
  };
}
