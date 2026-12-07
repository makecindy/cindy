import { REMOTE_SSH_RESULT_FIELDS, remoteSshIpcBindings, type RemoteSshDeps } from './remote-ssh.js';
/**
 * Host handlers for the registered desktop IPC channels
 * (`@cindy/maker-shared/host-ipc-registry`), one file per registry family.
 *
 * Family keys match HOST_IPC_FAMILIES and stay sorted; the route test checks
 * that each family binds exactly its own channels. main.ts only passes deps.
 *
 * Handlers receive `(args, ctx)` after the route validated the positional
 * arguments, verified the active owner, and (for writes) checked profile
 * writability. Long-running reads and writes may observe `ctx.signal` to stop
 * work early when the local client disconnects.
 */

import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { SupportedLocale } from '../../../desktop/src/shared/locale.js';
import { AGENT_BINARIES_RESULT_FIELDS, agentBinariesIpcBindings, type AgentBinariesIpcDeps } from './agent-binaries.js';
import { MAKER_BINARY_VERSION_RESULT_FIELDS, makerBinaryVersionIpcBindings, type MakerBinaryVersionDeps } from './maker-binary-version.js';
import { AGENT_RESOURCE_SETTINGS_RESULT_FIELDS, agentResourceSettingsIpcBindings, type AgentResourceSettingsIpcDeps } from './agent-resource-settings.js';
import { CINDY_MEDIA_RESULT_FIELDS, cindyMediaIpcBindings, type CindyMediaDeps } from './cindy-media.js';
import { GIT_WORKTREE_RESULT_FIELDS, gitWorktreeIpcBindings, type GitWorktreeDeps } from './git-worktree.js';
import { PROVIDER_CATALOG_RESULT_FIELDS, providerCatalogIpcBindings, type ProviderCatalogIpcDeps } from './provider-catalog.js';
import { BOT_DIRECTORY_RESULT_FIELDS, botDirectoryIpcBindings, type BotDirectoryDeps } from './bot-directory.js';
import { BOT_PROFILES_RESULT_FIELDS, botProfilesIpcBindings, type BotProfilesDeps } from './bot-profiles.js';
import {
  BOT_IM_SETTINGS_RESULT_FIELDS,
  botImSettingsIpcBindings,
  type BotImSettingsDeps,
} from './bot-im-settings.js';
import { builtinApiKeyIpcBindings, builtinApiKeyWriteBindings, type BuiltinApiKeyDeps, type BuiltinApiKeyWriteDeps } from './builtin-api-key.js';
import { CLOUD_COMPUTER_RESULT_FIELDS, cloudComputerIpcBindings, type CloudComputerDeps } from './cloud-computer.js';
import {
  MAKER_BOT_GROUP_OUTBOX_RESULT_FIELDS,
  makerBotGroupOutboxIpcBindings,
  type MakerBotGroupOutboxDeps,
} from './maker-bot-group-outbox.js';
import {
  DATABASE_SIZE_WARNING_RESULT_FIELDS,
  databaseSizeWarningIpcBindings,
  type DatabaseSizeWarningDeps,
} from './database-size-warning.js';
import {
  GHOSTS_RESULT_FIELDS,
  ghostsIpcBindings,
  type GhostsIpcDeps,
} from './ghosts.js';
import {
  MAKER_BROWSER_RESULT_FIELDS,
  makerBrowserIpcBindings,
  type MakerBrowserDeps,
} from './maker-browser.js';
import {
  MAKER_COMPACTION_RESULT_FIELDS,
  makerCompactionIpcBindings,
  type MakerCompactionDeps,
} from './maker-compaction.js';
import {
  MAKER_CONTEXT_WINDOW_RESULT_FIELDS,
  makerContextWindowIpcBindings,
  type MakerContextWindowDeps,
} from './maker-context-window.js';
import {
  MAKER_CORE_SETTINGS_RESULT_FIELDS,
  makerCoreSettingsIpcBindings,
  type MakerCoreSettingsDeps,
} from './maker-core-settings.js';
import { MAKER_GOAL_RESULT_FIELDS, makerGoalIpcBindings, type MakerGoalDeps } from './maker-goal.js';
import {
  MAKER_MCP_RESULT_FIELDS,
  makerMcpIpcBindings,
  type MakerMcpDeps,
} from './maker-mcp.js';
import {
  MAKER_MEMORY_RESULT_FIELDS,
  makerMemoryIpcBindings,
  type MakerMemoryDeps,
} from './maker-memory.js';
import {
  MAKER_MEMORY_ENTRIES_RESULT_FIELDS,
  makerMemoryEntriesIpcBindings,
  type MakerMemoryEntriesDeps,
} from './maker-memory-entries.js';
import { MAKER_MEMORY_SETTINGS_RESULT_FIELDS, makerMemorySettingsIpcBindings, type MakerMemorySettingsDeps } from './maker-memory-settings.js';
import {
  MAKER_MODEL_FAVORITES_RESULT_FIELDS,
  makerModelFavoritesIpcBindings,
  type MakerModelFavoritesDeps,
} from './maker-model-favorites.js';
import {
  MAKER_MODEL_SETTINGS_RESULT_FIELDS,
  makerModelSettingsIpcBindings,
  type MakerModelSettingsDeps,
} from './maker-model-settings.js';
import {
  MAKER_PI_PACKAGES_RESULT_FIELDS,
  makerPiPackagesIpcBindings,
  type MakerPiPackagesDeps,
} from './maker-pi-packages.js';
import {
  MAKER_PLUGINS_RESULT_FIELDS,
  makerPluginsIpcBindings,
  type MakerPluginsDeps,
} from './maker-plugins.js';
import {
  MAKER_RUNTIME_ROUTES_RESULT_FIELDS,
  makerRuntimeRoutesIpcBindings,
  type MakerRuntimeRoutesDeps,
} from './maker-runtime-routes.js';
import {
  MAKER_SCHEDULE_RESULT_FIELDS,
  makerScheduleIpcBindings,
  type MakerScheduleDeps,
} from './maker-schedule.js';
import {
  MAKER_SESSION_BACKGROUND_ACTIVITY_RESULT_FIELDS,
  makerSessionBackgroundActivityIpcBindings,
} from './maker-session-background-activity.js';
import {
  MAKER_SESSION_BACKGROUND_TASKS_RESULT_FIELDS,
  makerSessionBackgroundTasksIpcBindings,
  type MakerSessionBackgroundTasksDeps,
} from './maker-session-background-tasks.js';
import { MAKER_SIDE_CHAT_RESULT_FIELDS, makerSideChatIpcBindings } from './maker-side-chat.js';
import {
  MAKER_TASK_PROJECTIONS_RESULT_FIELDS,
  makerTaskProjectionsIpcBindings,
  type MakerTaskProjectionsDeps,
} from './maker-task-projections.js';
import { PLUGIN_AUTHOR_RESULT_FIELDS, pluginAuthorIpcBindings, type PluginAuthorIpcDeps } from './plugin-author.js';
import {
  MAKER_SUBSCRIPTION_ACCOUNTS_RESULT_FIELDS,
  makerSubscriptionAccountsIpcBindings,
  type MakerSubscriptionAccountsDeps,
} from './maker-subscription-accounts.js';
import {
  PLUGIN_MARKET_RESULT_FIELDS,
  pluginMarketIpcBindings,
  type PluginMarketIpcDeps,
} from './plugin-market.js';
import {
  MAKER_USAGE_RESULT_FIELDS,
  makerUsageIpcBindings,
  type MakerUsageDeps,
} from './maker-usage.js';

import { OWNER_LOCATION_RESULT_FIELDS, ownerLocationIpcBindings, type OwnerLocationReadsDeps } from './owner-location-reads.js';
import { SKILLHUB_RESULT_FIELDS, skillhubIpcBindings, type SkillhubIpcDeps } from './skillhub.js';
import { SUBSCRIPTION_POOL_QUOTA_RESULT_FIELDS, subscriptionPoolQuotaIpcBindings, type SubscriptionPoolQuotaIpcDeps } from './subscription-pool-quota.js';
import type { HostAssemblyContext, HostFamilyAssembly } from '../assembly/context.js';
import { HOST_FAMILY_ASSEMBLY, assembleHostFamilies, assembledResultFields } from '../assembly/manifest.js';

export type { HostIpcHandlerContext };
export type HostIpcBinding = (args: readonly unknown[], ctx: HostIpcHandlerContext & { readonly uiLocale?: SupportedLocale }) => unknown;

/**
 * Every property of `T`, marked the way the registry schema marks it. Used with
 * `satisfies` on a literal table, so a property added to or removed from `T`,
 * or one that changes between optional and required, fails type checking.
 */
export type ResultFields<T> = { readonly [K in keyof T]-?: {} extends Pick<T, K> ? 'optional' : 'required' };

/**
 * Per channel, one table per object in the result schema, keyed by its schema
 * path (`result`, `result[]`, `result.tasks[]`). The route test requires a
 * table for every object a registered result contains and compares them with
 * the schema, so a type change in the code that produces a result fails the
 * build or the tests instead of only logging `result_mismatch` at run time.
 */
export type HostIpcResultFields = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, 'optional' | 'required'>>>>>>;

const INLINE_HOST_IPC_RESULT_FIELDS: HostIpcResultFields = {
  ...AGENT_BINARIES_RESULT_FIELDS,
  ...AGENT_RESOURCE_SETTINGS_RESULT_FIELDS,
  ...BOT_DIRECTORY_RESULT_FIELDS,
  ...BOT_IM_SETTINGS_RESULT_FIELDS,
  ...BOT_PROFILES_RESULT_FIELDS,
  ...CINDY_MEDIA_RESULT_FIELDS,
  ...CLOUD_COMPUTER_RESULT_FIELDS,
  ...MAKER_BOT_GROUP_OUTBOX_RESULT_FIELDS,
  ...DATABASE_SIZE_WARNING_RESULT_FIELDS,
  ...GHOSTS_RESULT_FIELDS,
  ...GIT_WORKTREE_RESULT_FIELDS,
  ...MAKER_BINARY_VERSION_RESULT_FIELDS,
  ...MAKER_BROWSER_RESULT_FIELDS,
  ...MAKER_COMPACTION_RESULT_FIELDS,
  ...MAKER_CONTEXT_WINDOW_RESULT_FIELDS,
  ...MAKER_CORE_SETTINGS_RESULT_FIELDS,
  ...MAKER_GOAL_RESULT_FIELDS,
  ...MAKER_MCP_RESULT_FIELDS,
  ...MAKER_MEMORY_RESULT_FIELDS,
  ...MAKER_MEMORY_ENTRIES_RESULT_FIELDS,
  ...MAKER_MEMORY_SETTINGS_RESULT_FIELDS,
  ...MAKER_MODEL_FAVORITES_RESULT_FIELDS,
  ...MAKER_MODEL_SETTINGS_RESULT_FIELDS,
  ...MAKER_PI_PACKAGES_RESULT_FIELDS,
  ...MAKER_PLUGINS_RESULT_FIELDS,
  ...MAKER_RUNTIME_ROUTES_RESULT_FIELDS,
  ...MAKER_SCHEDULE_RESULT_FIELDS,
  ...MAKER_SESSION_BACKGROUND_ACTIVITY_RESULT_FIELDS,
  ...MAKER_SESSION_BACKGROUND_TASKS_RESULT_FIELDS,
  ...MAKER_SIDE_CHAT_RESULT_FIELDS,
  ...MAKER_TASK_PROJECTIONS_RESULT_FIELDS,
  ...MAKER_SUBSCRIPTION_ACCOUNTS_RESULT_FIELDS,
  ...MAKER_USAGE_RESULT_FIELDS,
  ...OWNER_LOCATION_RESULT_FIELDS,
  ...PLUGIN_AUTHOR_RESULT_FIELDS,
  ...PLUGIN_MARKET_RESULT_FIELDS,
  ...PROVIDER_CATALOG_RESULT_FIELDS,
  ...REMOTE_SSH_RESULT_FIELDS,
  ...SKILLHUB_RESULT_FIELDS,
  ...SUBSCRIPTION_POOL_QUOTA_RESULT_FIELDS,
};

/** Result-field tables of the inline families plus those of `manifest`; a channel described twice is a startup error. */
export function hostIpcResultFields(manifest: readonly HostFamilyAssembly[]): HostIpcResultFields {
  const assembled = assembledResultFields(manifest);
  const twice = Object.keys(assembled).filter(channel => Object.prototype.hasOwnProperty.call(INLINE_HOST_IPC_RESULT_FIELDS, channel));
  if (twice.length) throw new Error(`Host IPC result fields for ${twice.join(', ')} are declared twice (again in the assembly manifest)`);
  return { ...INLINE_HOST_IPC_RESULT_FIELDS, ...assembled };
}

export const HOST_IPC_RESULT_FIELDS: HostIpcResultFields = hostIpcResultFields(HOST_FAMILY_ASSEMBLY);

export type HostIpcBindingsDeps =
  & AgentBinariesIpcDeps
  & AgentResourceSettingsIpcDeps
  & BotDirectoryDeps
  & BotImSettingsDeps
  & BotProfilesDeps
  & BuiltinApiKeyDeps
  & { builtinApiKeyWrites: BuiltinApiKeyWriteDeps }
  & CindyMediaDeps
  & CloudComputerDeps
  & DatabaseSizeWarningDeps
  & GhostsIpcDeps
  & GitWorktreeDeps
  & MakerBinaryVersionDeps
  & Partial<MakerBotGroupOutboxDeps>
  & MakerBrowserDeps
  & MakerCompactionDeps
  & MakerContextWindowDeps
  & MakerCoreSettingsDeps
  & MakerGoalDeps
  & MakerMcpDeps
  & MakerMemoryDeps
  & MakerMemoryEntriesDeps
  & MakerMemorySettingsDeps
  & MakerModelFavoritesDeps
  & MakerModelSettingsDeps
  & MakerPiPackagesDeps
  & MakerPluginsDeps
  & MakerRuntimeRoutesDeps
  & MakerScheduleDeps
  & MakerSessionBackgroundTasksDeps
  & MakerTaskProjectionsDeps
  & MakerSubscriptionAccountsDeps
  & MakerUsageDeps
  & OwnerLocationReadsDeps
  & PluginAuthorIpcDeps
  & PluginMarketIpcDeps
  & ProviderCatalogIpcDeps
  & RemoteSshDeps
  & SkillhubIpcDeps
  & SubscriptionPoolQuotaIpcDeps;

/** Bindings per registry family, keyed by family name (sorted to match HOST_IPC_FAMILIES). */
export function createHostIpcFamilyBindings(deps: HostIpcBindingsDeps): Record<string, Record<string, HostIpcBinding>> {
  return {
    'bot-directory': botDirectoryIpcBindings(deps),
    'bot-im-settings': botImSettingsIpcBindings(deps),
    'bot-profiles': botProfilesIpcBindings(deps),
    'builtin-api-key': { ...builtinApiKeyIpcBindings(deps), ...builtinApiKeyWriteBindings(deps.builtinApiKeyWrites) },
    'cindy-media': cindyMediaIpcBindings(deps),
    'cloud-computer': cloudComputerIpcBindings(deps),
    'database-size-warning': databaseSizeWarningIpcBindings(deps),
    'ghosts': ghostsIpcBindings(deps),
    'git-worktree': gitWorktreeIpcBindings(deps),
    'maker-agent-binaries': agentBinariesIpcBindings(deps),
    'maker-agent-resource-settings': agentResourceSettingsIpcBindings(deps),
    'maker-binary-version': makerBinaryVersionIpcBindings(deps),
    'maker-bot-group-outbox': makerBotGroupOutboxIpcBindings(deps),
    'maker-browser': makerBrowserIpcBindings(deps),
    'maker-compaction': makerCompactionIpcBindings(deps),
    'maker-context-window': makerContextWindowIpcBindings(deps),
    'maker-core-settings': makerCoreSettingsIpcBindings(deps),
    'maker-goal': makerGoalIpcBindings(deps),
    'maker-mcp': makerMcpIpcBindings(deps),
    'maker-memory': makerMemoryIpcBindings(deps),
    'maker-memory-entries': makerMemoryEntriesIpcBindings(deps),
    'maker-memory-settings': makerMemorySettingsIpcBindings(deps),
    'maker-model-favorites': makerModelFavoritesIpcBindings(deps),
    'maker-model-settings': makerModelSettingsIpcBindings(deps),
    'maker-pi-packages': makerPiPackagesIpcBindings(deps),
    'maker-plugins': makerPluginsIpcBindings(deps),
    'maker-runtime-routes': makerRuntimeRoutesIpcBindings(deps),
    'maker-schedule': makerScheduleIpcBindings(deps),
    'maker-session-background-activity': makerSessionBackgroundActivityIpcBindings(),
    'maker-session-background-tasks': makerSessionBackgroundTasksIpcBindings(deps),
    'maker-side-chat': makerSideChatIpcBindings(),
    'maker-subscription-accounts': makerSubscriptionAccountsIpcBindings(deps),
    'maker-subscription-pool': subscriptionPoolQuotaIpcBindings(deps),
    'maker-task-projections': makerTaskProjectionsIpcBindings(deps),
    'maker-usage': makerUsageIpcBindings(deps),
    'owner-location-reads': ownerLocationIpcBindings(deps),
    'plugin-author': pluginAuthorIpcBindings(deps),
    'plugin-market': pluginMarketIpcBindings(deps),
    'provider-catalog': providerCatalogIpcBindings(deps),
    'remote-ssh': remoteSshIpcBindings(deps),
    skillhub: skillhubIpcBindings(deps),
  };
}

/** Flat channel → handler table for createHostIpcRoute; a channel bound twice is a startup error. */
export function mergeHostIpcBindings(families: Record<string, Record<string, HostIpcBinding>>): Record<string, HostIpcBinding> {
  const merged: Record<string, HostIpcBinding> = {};
  for (const [family, bindings] of Object.entries(families)) {
    for (const [channel, handler] of Object.entries(bindings)) {
      if (Object.prototype.hasOwnProperty.call(merged, channel)) {
        throw new Error(`Host IPC channel ${channel} is bound twice (again in ${family})`);
      }
      merged[channel] = handler;
    }
  }
  return merged;
}

/**
 * The production table: families wired inline from `deps` plus those in the assembly manifest.
 * main.ts passes no `manifest`; tests pass one to exercise a non-empty manifest.
 */
export function createHostIpcBindings(
  deps: HostIpcBindingsDeps,
  assembly: HostAssemblyContext,
  manifest: readonly HostFamilyAssembly[] = HOST_FAMILY_ASSEMBLY,
): Record<string, HostIpcBinding> {
  if (!assembly) throw new Error('createHostIpcBindings needs the Host assembly context');
  return mergeHostIpcBindings(assembleHostFamilies(manifest, assembly, createHostIpcFamilyBindings(deps)));
}
