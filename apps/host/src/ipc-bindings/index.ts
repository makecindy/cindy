import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { SupportedLocale } from '../../../desktop/src/shared/locale.js';
import type { HostAssemblyContext, HostFamilyAssembly } from '../assembly/context.js';
import { HOST_FAMILY_ASSEMBLY, assembleHostFamilies, assembledResultFields } from '../assembly/manifest.js';
import { attachNativeInternalBindings } from '../assembly/native-internal-ipc.js';
import { BOT_DIRECTORY_RESULT_FIELDS, botDirectoryIpcBindings, type BotDirectoryDeps } from './bot-directory.js';
import { BOT_IM_SETTINGS_RESULT_FIELDS, botImSettingsIpcBindings, type BotImSettingsDeps } from './bot-im-settings.js';
import { BOT_PROFILES_RESULT_FIELDS, botProfilesIpcBindings, type BotProfilesDeps } from './bot-profiles.js';
import { builtinApiKeyFamilyBindings, type BuiltinApiKeyFamilyDeps } from './builtin-api-key.js';
import { CLOUD_COMPUTER_RESULT_FIELDS, cloudComputerIpcBindings, type CloudComputerDeps } from './cloud-computer.js';
import { DATABASE_SIZE_WARNING_RESULT_FIELDS, databaseSizeWarningIpcBindings, type DatabaseSizeWarningDeps } from './database-size-warning.js';
import { GIT_WORKTREE_RESULT_FIELDS, gitWorktreeIpcBindings, type GitWorktreeDeps } from './git-worktree.js';
import { MAKER_BINARY_VERSION_RESULT_FIELDS, makerBinaryVersionIpcBindings, type MakerBinaryVersionDeps } from './maker-binary-version.js';
import { MAKER_BOT_GROUP_OUTBOX_RESULT_FIELDS, makerBotGroupOutboxIpcBindings, type MakerBotGroupOutboxFamilyDeps } from './maker-bot-group-outbox.js';
import { MAKER_BROWSER_RESULT_FIELDS, makerBrowserIpcBindings, type MakerBrowserDeps } from './maker-browser.js';
import { MAKER_COMPACTION_RESULT_FIELDS, makerCompactionIpcBindings, type MakerCompactionDeps } from './maker-compaction.js';
import { MAKER_CONTEXT_WINDOW_RESULT_FIELDS, makerContextWindowIpcBindings, type MakerContextWindowDeps } from './maker-context-window.js';
import { MAKER_CORE_SETTINGS_RESULT_FIELDS, makerCoreSettingsIpcBindings, type MakerCoreSettingsDeps } from './maker-core-settings.js';
import { MAKER_MCP_RESULT_FIELDS, makerMcpIpcBindings, type MakerMcpDeps } from './maker-mcp.js';
import { MAKER_MEMORY_RESULT_FIELDS, makerMemoryIpcBindings, type MakerMemoryDeps } from './maker-memory.js';
import { MAKER_MEMORY_ENTRIES_RESULT_FIELDS, makerMemoryEntriesIpcBindings, type MakerMemoryEntriesDeps } from './maker-memory-entries.js';
import { MAKER_MEMORY_SETTINGS_RESULT_FIELDS, makerMemorySettingsIpcBindings, type MakerMemorySettingsDeps } from './maker-memory-settings.js';
import { MAKER_MODEL_FAVORITES_RESULT_FIELDS, makerModelFavoritesIpcBindings, type MakerModelFavoritesDeps } from './maker-model-favorites.js';
import { MAKER_MODEL_SETTINGS_RESULT_FIELDS, makerModelSettingsIpcBindings, type MakerModelSettingsDeps } from './maker-model-settings.js';
import { MAKER_PI_PACKAGES_RESULT_FIELDS, makerPiPackagesIpcBindings, type MakerPiPackagesDeps } from './maker-pi-packages.js';
import { MAKER_PLUGINS_RESULT_FIELDS, makerPluginsIpcBindings, type MakerPluginsDeps } from './maker-plugins.js';
import { MAKER_RUNTIME_ROUTES_RESULT_FIELDS, makerRuntimeRoutesIpcBindings, type MakerRuntimeRoutesDeps } from './maker-runtime-routes.js';
import { MAKER_SCHEDULE_RESULT_FIELDS, makerScheduleIpcBindings, type MakerScheduleDeps } from './maker-schedule.js';
import { MAKER_SESSION_BACKGROUND_ACTIVITY_RESULT_FIELDS, makerSessionBackgroundActivityIpcBindings } from './maker-session-background-activity.js';
import { MAKER_SESSION_BACKGROUND_TASKS_RESULT_FIELDS, makerSessionBackgroundTasksIpcBindings, type MakerSessionBackgroundTasksDeps } from './maker-session-background-tasks.js';
import { MAKER_SIDE_CHAT_RESULT_FIELDS, makerSideChatIpcBindings } from './maker-side-chat.js';
import { MAKER_SUBSCRIPTION_ACCOUNTS_RESULT_FIELDS, makerSubscriptionAccountsIpcBindings, type MakerSubscriptionAccountsDeps } from './maker-subscription-accounts.js';
import { MAKER_TASK_PROJECTIONS_RESULT_FIELDS, makerTaskProjectionsIpcBindings, type MakerTaskProjectionsDeps } from './maker-task-projections.js';
import { MAKER_USAGE_RESULT_FIELDS, makerUsageIpcBindings, type MakerUsageDeps } from './maker-usage.js';
import { makerWorkerPermissionIpcBindings, type MakerWorkerPermissionDeps } from './maker-worker-permission.js';
import { OWNER_LOCATION_RESULT_FIELDS, ownerLocationIpcBindings, type OwnerLocationReadsDeps } from './owner-location-reads.js';
import { PLUGIN_MARKET_RESULT_FIELDS, pluginMarketIpcBindings, type PluginMarketIpcDeps } from './plugin-market.js';
import { SKILLHUB_RESULT_FIELDS, skillhubIpcBindings, type SkillhubIpcDeps } from './skillhub.js';

type HostBindingContext = HostIpcHandlerContext & {
  readonly uiLocale?: SupportedLocale;
  readonly paging?: { connection: string; sequence: number; clientVersion: string };
  readonly registerReplyCheck?: (check: () => boolean) => void;
  readonly platformClient?: Pick<ReturnType<typeof import('../platform/client-bridge.js').createPlatformClientBridge>, 'readPluginTransfer'> &
    Partial<Pick<ReturnType<typeof import('../platform/client-bridge.js').createPlatformClientBridge>, 'captureCindyFileWindow' | 'captureLibraryPickWindow' | 'captureSetupWindow' | 'requestMaintenanceDirectory'>>;
};
export type { HostBindingContext as HostIpcHandlerContext };
export type HostIpcBinding = (args: readonly unknown[], ctx: HostBindingContext) => unknown;

export type ResultFields<T> = { readonly [K in keyof T]-?: {} extends Pick<T, K> ? 'optional' : 'required' };

export type HostIpcResultFields = Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, 'optional' | 'required'>>>>>>;

const INLINE_HOST_IPC_RESULT_FIELDS: HostIpcResultFields = {
  ...BOT_DIRECTORY_RESULT_FIELDS,
  ...BOT_IM_SETTINGS_RESULT_FIELDS,
  ...BOT_PROFILES_RESULT_FIELDS,
  ...CLOUD_COMPUTER_RESULT_FIELDS,
  ...DATABASE_SIZE_WARNING_RESULT_FIELDS,
  ...GIT_WORKTREE_RESULT_FIELDS,
  ...MAKER_BINARY_VERSION_RESULT_FIELDS,
  ...MAKER_BOT_GROUP_OUTBOX_RESULT_FIELDS,
  ...MAKER_BROWSER_RESULT_FIELDS,
  ...MAKER_COMPACTION_RESULT_FIELDS,
  ...MAKER_CONTEXT_WINDOW_RESULT_FIELDS,
  ...MAKER_CORE_SETTINGS_RESULT_FIELDS,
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
  ...MAKER_SUBSCRIPTION_ACCOUNTS_RESULT_FIELDS,
  ...MAKER_TASK_PROJECTIONS_RESULT_FIELDS,
  ...MAKER_USAGE_RESULT_FIELDS,
  ...OWNER_LOCATION_RESULT_FIELDS,
  ...PLUGIN_MARKET_RESULT_FIELDS,
  ...SKILLHUB_RESULT_FIELDS,
};

export function hostIpcResultFields(manifest: readonly HostFamilyAssembly[]): HostIpcResultFields {
  const assembled = assembledResultFields(manifest);
  const twice = Object.keys(assembled).filter(channel => Object.prototype.hasOwnProperty.call(INLINE_HOST_IPC_RESULT_FIELDS, channel));
  if (twice.length) throw new Error(`Host IPC result fields for ${twice.join(', ')} are declared twice (again in the assembly manifest)`);
  return { ...INLINE_HOST_IPC_RESULT_FIELDS, ...assembled };
}

export const HOST_IPC_RESULT_FIELDS: HostIpcResultFields = hostIpcResultFields(HOST_FAMILY_ASSEMBLY);

export type HostIpcBindingsDeps =
  & BotDirectoryDeps
  & BotImSettingsDeps
  & BotProfilesDeps
  & BuiltinApiKeyFamilyDeps
  & CloudComputerDeps
  & DatabaseSizeWarningDeps
  & GitWorktreeDeps
  & MakerBinaryVersionDeps
  & MakerBotGroupOutboxFamilyDeps
  & MakerBrowserDeps
  & MakerCompactionDeps
  & MakerContextWindowDeps
  & MakerCoreSettingsDeps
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
  & MakerSubscriptionAccountsDeps
  & MakerTaskProjectionsDeps
  & MakerUsageDeps
  & MakerWorkerPermissionDeps
  & OwnerLocationReadsDeps
  & PluginMarketIpcDeps
  & SkillhubIpcDeps;

export function createHostIpcFamilyBindings(deps: HostIpcBindingsDeps, assembly?: HostAssemblyContext): Record<string, Record<string, HostIpcBinding>> {
  if (assembly) {
    deps = {
      ...deps,
      cachedServerIcon: assembly.captureCachedServerIconOperation,
      isWorktreeTurnRunning: deps.isWorktreeTurnRunning ?? ((sessionId, worktreePath) => {
        const check = assembly.worktreeWrites.isWorktreePathBusy;
        if (!check) {
          throwIpcError('UNSUPPORTED_CAPABILITY', 'Worktree turn busy check is not available');
        }
        return check(sessionId, worktreePath);
      }),
      onWorktreeChanged: deps.onWorktreeChanged ?? ((sessionId, owner) =>
        assembly.worktreeWrites.publishWorktreeChanged?.(sessionId, owner)),
    };
  }
  return {
    'bot-directory': botDirectoryIpcBindings(deps),
    'bot-im-settings': botImSettingsIpcBindings(deps),
    'bot-profiles': botProfilesIpcBindings(deps),
    'builtin-api-key': builtinApiKeyFamilyBindings(deps),
    'cloud-computer': cloudComputerIpcBindings(deps),
    'database-size-warning': databaseSizeWarningIpcBindings(deps),
    'git-worktree': gitWorktreeIpcBindings(deps),
    'maker-binary-version': makerBinaryVersionIpcBindings(deps),
    'maker-bot-group-outbox': makerBotGroupOutboxIpcBindings(deps),
    'maker-browser': makerBrowserIpcBindings(deps),
    'maker-compaction': makerCompactionIpcBindings(deps),
    'maker-context-window': makerContextWindowIpcBindings(deps),
    'maker-core-settings': makerCoreSettingsIpcBindings(deps),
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
    'maker-task-projections': makerTaskProjectionsIpcBindings(deps),
    'maker-usage': makerUsageIpcBindings(deps),
    'maker-worker-permission': makerWorkerPermissionIpcBindings(deps),
    'owner-location-reads': ownerLocationIpcBindings(deps),
    'plugin-market': pluginMarketIpcBindings(deps),
    'skillhub': skillhubIpcBindings(deps),
  };
}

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

export function createHostIpcBindings(
  deps: HostIpcBindingsDeps,
  assembly: HostAssemblyContext,
  manifest: readonly HostFamilyAssembly[] = HOST_FAMILY_ASSEMBLY,
): Record<string, HostIpcBinding> {
  if (!assembly) throw new Error('createHostIpcBindings needs the Host assembly context');
  return attachNativeInternalBindings(
    mergeHostIpcBindings(assembleHostFamilies(manifest, assembly, createHostIpcFamilyBindings(deps, assembly))), manifest, assembly);
}
