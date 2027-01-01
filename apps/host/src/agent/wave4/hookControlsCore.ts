import { z } from 'zod';
import {
  HOOK_CONTROL_EVENT as event, HOOK_CONTROL_INVOKE as channel, HOOK_WORKSPACE_ALIAS_RE,
  HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES, type HookWorkspacePrefs, type HookWorkspaceProviderSourceEntry,
} from '../../../../desktop/src/shared/hookControlIpc.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { setLifecycleAnnouncementFromIpc } from '../../../../desktop/src/main/hook-control/lifecycleAnnouncementIpc.js';
import { setSlackCommunicationsFromIpc } from '../../../../desktop/src/main/hook-control/slackCommunicationsIpc.js';
import { throwHookPrefsError } from '../../../../desktop/src/main/hook-control/officialBindingControlCore.js';
import {
  commitHostSharedProjectPrefs, commitHostSharedProviderSource,
} from '../../../../desktop/src/main/hook-control/sharedProjectPrefs.js';
import {
  getHostWorkspacePrefsStore, SHARED_PREFS_CHANNEL,
} from '../../../../desktop/src/main/hook-control/workspacePrefsStore.js';
import { getHostWorkspaceProviderSourceStore } from '../../../../desktop/src/main/hook-control/workspaceProviderSourceStore.js';
import { createLogger } from '../../../../desktop/src/main/logger.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { ImOwnerPorts, ImRequestScope } from './officialAndTeammateRuntime.js';

const log = createLogger('host:hook-controls');

const SHARED_PREFS_GET_V2 = `${channel.SHARED_PREFS_GET}:v2` as const;
const SHARED_PREFS_SET_V2 = `${channel.SHARED_PREFS_SET}:v2` as const;

export const hookControls = [
  channel.SET_LIFECYCLE_ANNOUNCEMENT, channel.SET_SLACK_COMMUNICATIONS, channel.SET_X_COMPANION,
  channel.SHARED_PREFS_GET, SHARED_PREFS_GET_V2, channel.SHARED_PREFS_SET, SHARED_PREFS_SET_V2,
  channel.TELEGRAM_BEHAVIOR_SET, channel.TELEGRAM_GROUP_ACTIVATION_SET, channel.WORKSPACE_PROVIDER_SOURCE_SET,
] as const;
type Name = typeof hookControls[number];
type Check = () => void;
type Ports = {
  connection: ImOwnerPorts['official'];
  assertOwner: Check;
  publish(event: Record<string, unknown>): void;
  changeCompanion(payload: unknown): unknown;
};

const workspace = z.string().regex(HOOK_WORKSPACE_ALIAS_RE);
const field = z.string().max(128).nullish();
const worktreeMode = z.enum(['on-demand', 'direct']).nullish();
const shared = z.object({
  workspace, patch: z.object({ model: field, effort: field, agentKind: field, permissionMode: field }).strict(),
}).strict();
const sharedV2 = z.object({
  workspace, patch: z.object({
    model: field, effort: field, agentKind: field, permissionMode: field, worktreeMode,
  }).strict(),
}).strict();

function legacySharedPrefs(rows: readonly HookWorkspacePrefs[]): HookWorkspacePrefs[] {
  return rows
    .filter((row) => row.model !== null || row.effort !== null || row.agentKind !== null || row.permissionMode !== null)
    .map(({ worktreeMode: _ignored, ...rest }) => rest);
}
const source = z.object({
  workspace, channel: z.enum(['slack', 'telegram', 'x', 'feishu', 'shared']),
  teamId: z.string().min(1).max(64).nullish(), providerId: z.string().min(1).max(128).nullish(),
  agentDeviceId: z.string().regex(/^[A-Za-z0-9_.:-]{1,128}$/).nullish(), modelGroup: z.string().trim().min(1).max(128).nullish(),
}).strict().refine(row => row.providerId || (!row.agentDeviceId && !row.modelGroup));
const bindingId = z.string().min(1).max(512);
const behavior = z.object({
  bindingId, patch: z.object({
    emojiReactions: z.enum(['off', 'minimal', 'expressive']).optional(),
    replyQuoteDm: z.enum(['off', 'first']).optional(),
    replyQuoteGroup: z.enum(['off', 'first', 'all']).optional(),
  }).strict().refine(patch => Object.keys(patch).length > 0),
}).strict();
const activation = z.object({
  bindingId, chatId: z.string().max(32).regex(/^-?[0-9]+$/), mode: z.enum(['mention', 'always']),
}).strict();
const bot = z.string().min(1).max(512).nullable();
function parse<T>(schema: z.ZodType<T>, value: unknown) {
  const result = schema.safeParse(value);
  if (!result.success) throwIpcError('INVALID_PARAMS', 'Invalid Hook setting');
  return result.data;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Hook settings are no longer current');
}

function sourcesView(entries: HookWorkspaceProviderSourceEntry[]) {
  return entries.map(({ channel, teamId, workspace, providerId, agentDeviceId, modelGroup }) => ({
    channel, teamId, workspace, providerId, ...(agentDeviceId && { agentDeviceId }), ...(modelGroup && { modelGroup }),
  }));
}

async function setSource(payload: unknown, admit: Check) {
  const { channel, teamId = null, workspace, providerId, agentDeviceId, modelGroup } = parse(source, payload);
  const store = getHostWorkspaceProviderSourceStore();
  if (channel === SHARED_PREFS_CHANNEL) {
    if (getHostWorkspacePrefsStore().inspect().status !== 'ready' || store.inspect().status !== 'ready') unavailable();
    const entries = await commitHostSharedProviderSource(
      { teamId, workspace, providerId: providerId ?? null, agentDeviceId, modelGroup },
      { assertWritable: admit, assertCurrent: admit },
    );
    return sourcesView(entries);
  }
  const before = store.inspect();
  if (before.status !== 'ready') unavailable();
  const rest = before.value.entries.filter(row =>
    row.channel !== channel || row.workspace !== workspace || row.teamId !== teamId);
  if (providerId) {
    if (rest.length >= HOOK_WORKSPACE_PROVIDER_SOURCE_MAX_ENTRIES) throwIpcError('INVALID_PARAMS', 'Too many Hook routes');
    rest.push({ channel, teamId, workspace, providerId, ...(agentDeviceId && { agentDeviceId }), ...(modelGroup && { modelGroup }) });
  }
  const saved = await store.commitAtomic({ set: { entries: rest } }, {
    expectedRevision: before.revision, assertWritable: admit, assertCurrent: admit,
  });
  return sourcesView(saved.value.entries);
}

export function captureHookControl(
  name: Name, args: unknown[], ctx: HostIpcHandlerContext, grant: ImRequestScope, ports: Ports,
) {
  if (ctx.caller !== 'local' || !ctx.assertCallerAuthorized || !ctx.registerReplyCheck) unavailable();
  const authorized = ctx.assertCallerAuthorized;
  grant.assertBeforeCommit();
  authorized();
  ports.assertOwner();
  const db = getCurrentDbClientSnapshot();
  if (!db || db.userId !== ctx.owner.dataOwnerId) unavailable();
  const original = ports.connection() ?? unavailable();
  const settings = original.officialSettings();
  const { manager, store } = settings;
  const deliver = () => {
    ctx.signal.throwIfAborted();
    authorized();
    grant.assertCurrent();
    ports.assertOwner();
    original.assertHookIdentity();
    if (getCurrentDbClientSnapshot() !== db) unavailable();
  };
  const admit = () => {
    deliver();
    grant.assertBeforeCommit();
    settings.assertCurrent();
    if (ports.connection() !== original) unavailable();
  };
  ctx.registerReplyCheck(() => { try { deliver(); return true; } catch { return false; } });
  const publish = (key: string, payload: unknown) => {
    deliver();
    ports.publish({ type: 'plugin_push', channel: key, payload });
  };
  const apply = async () => {
    admit();
    const [payload] = args;
    if (name === channel.SET_X_COMPANION) {
      const input = parse(z.object({ botId: bot, expectedBotId: bot }).strict(), payload);
      return ports.changeCompanion({ ...input, provider: 'x' });
    }
    if (name === channel.SET_LIFECYCLE_ANNOUNCEMENT || name === channel.SET_SLACK_COMMUNICATIONS) {
      if (!store.withWriteAdmission) unavailable();
      const result = name === channel.SET_LIFECYCLE_ANNOUNCEMENT
        ? store.withWriteAdmission(admit, () => setLifecycleAnnouncementFromIpc(manager,
          parse(z.object({ enabled: z.boolean() }).strict(), payload).enabled, { warn() {} }))
        : await setSlackCommunicationsFromIpc({
          snapshot: manager.snapshot,
          setSlackCommunications: (teamId, enabled) => manager.setSlackCommunications(teamId, enabled, admit),
        }, payload);
      publish(event.STATUS_CHANGED, result.hook);
      return result;
    }
    if (name === channel.WORKSPACE_PROVIDER_SOURCE_SET) {
      const entries = await setSource(payload, admit);
      publish(event.WORKSPACE_PROVIDER_SOURCE_CHANGED, entries);
      return { entries };
    }
    if (name === channel.SHARED_PREFS_GET || name === channel.SHARED_PREFS_SET ||
        name === SHARED_PREFS_GET_V2 || name === SHARED_PREFS_SET_V2) {
      const isV2 = name === SHARED_PREFS_GET_V2 || name === SHARED_PREFS_SET_V2;
      const update = name === channel.SHARED_PREFS_SET
        ? parse(shared, payload)
        : name === SHARED_PREFS_SET_V2
          ? parse(sharedV2, payload)
          : null;
      if (getHostWorkspacePrefsStore().inspect().status !== 'ready' ||
          getHostWorkspaceProviderSourceStore().inspect().status !== 'ready') unavailable();
      admit();
      const { adopted, prefs } = await commitHostSharedProjectPrefs(update, {
        assertWritable: admit, assertCurrent: admit,
      });
      const view = { prefs };
      if (update || adopted.length > 0) {
        publish(event.SHARED_PREFS_CHANGED, view);
        try {
          admit();
          await original.syncSharedPrefs(admit);
        } catch {
          log.warn('Failed to sync shared workspace preferences to official channel after commit');
        }
      }
      return { prefs: isV2 ? view : { prefs: legacySharedPrefs(prefs) } };
    }
    try {
      const send = () => {
        if (name === channel.TELEGRAM_BEHAVIOR_SET) {
          const { bindingId, patch } = parse(behavior, payload);
          return manager.setTelegramBehavior(bindingId, patch, admit);
        }
        const { bindingId, chatId, mode } = parse(activation, payload);
        return manager.setTelegramGroupActivation(bindingId, chatId, mode, admit);
      };
      const view = await send();
      publish(event.TELEGRAM_BEHAVIOR_CHANGED, view);
      return { behavior: view };
    } catch (error) {
      throwHookPrefsError(error);
    }
  };
  return async () => {
    const value = await apply();
    deliver();
    return value;
  };
}
