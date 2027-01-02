import { realpathSync } from 'node:fs';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostBotLifecycleResources } from '../agent/m8/botLifecycleResources.js';
import { RECENT_WORKDIRS_CHANGED_CHANNEL } from '../agent/session-move.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
import { BOT_PROFILES_RESULT_FIELDS } from '../ipc-bindings/bot-profiles.js';
import { BOT_RESOURCES_RESULT_FIELDS } from '../ipc-bindings/bot-resources.js';
import { COMPANION_CLOUD_RESULT_FIELDS } from '../ipc-bindings/companion-cloud.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { createBotResourcesCollabBindings } from './bot-resources-collab-stage5.js';
import { makerCollaborationSettingsFamily } from './maker-collaboration-settings.js';
import { captureReplyIdentity } from './reply-scope.js';
import type { wireWave4BotRecords } from './wiring/wave4-bot-records.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    readonly botRecordsWriter: ReturnType<typeof wireWave4BotRecords>['botRecordsWriter'];
  }
}

const channels = ['maker:collaboration-settings:reset', 'maker:collaboration-settings:set'] as const;
const fields = makerCollaborationSettingsFamily.resultFields['maker:collaboration-settings:get'];

const memoryChannels = ['local-db:bots:memory:delete', 'local-db:bots:memory:list', 'local-db:bots:memory:read', 'local-db:bots:memory:update'] as const;
const commonFields = { filename: 'required', type: 'required', title: 'required', updatedAt: 'required' } as const;
const detail = { result: { ...commonFields, body: 'required' } } as const;
const records = [
  'local-db:bots:dm-thread:ensure',
  'local-db:bots:dm-thread:list',
  'local-db:bots:projects:set',
  'local-db:bots:update',
  'maker:bot-read-state',
  'maker:companion-cloud:set-sync',
  'maker:group-bot-settings:get',
  'maker:group-bot-settings:resume-guests',
  'maker:group-bot-settings:set',
] as const;
const lifecycle = 'maker:bot-lifecycle:action';
const lifecycleChanged = 'maker:bot-lifecycle:changed';
const affected = Object.fromEntries(
  ['sessions', 'routes', 'automations', 'delegations', 'deliveries', 'worktrees'].map(key => [key, 'required' as const]));

const groupBotSettingsFields = {
  result: {
    settings: 'required', runtime: 'required', effectiveProjectDir: 'required',
    availableProjects: 'required', botProfile: 'optional',
  },
  'result.settings': {
    projectMode: 'required', projectDir: 'required', modelRoute: 'required', systemPrompt: 'required',
    allowGuestMemory: 'required', whoCanAsk: 'required', trustedMemberIds: 'required',
    guestPermission: 'required', idleGuestLimitEnabled: 'required', idleGuestLimitMax: 'required',
  },
  'result.settings.modelRoute': {
    agentKind: 'required', model: 'required', providerId: 'optional', effort: 'optional',
    fastMode: 'optional', modelGroup: 'optional', agentDeviceId: 'optional',
  },
  'result.runtime': {
    consecutiveGuestReplies: 'required', guestPaused: 'required', lastOwnerSeq: 'required',
  },
  'result.availableProjects[]': { path: 'required', name: 'required' },
  'result.botProfile': {
    agentKind: 'required', model: 'required', providerId: 'optional',
    agentDeviceId: 'optional', effort: 'optional',
  },
} as const;

function captureBindings(ctx: HostAssemblyContext) {
  const writer = ctx.botRecordsWriter;
  const lease = writer.lease(), manager = writer.memory(), database = getCurrentDbClientSnapshot();
  const current = () => writer.lease() === lease && writer.memory() === manager && getCurrentDbClientSnapshot() === database;
  if (!lease || !database) throwIpcError('PRECONDITION_FAILED', 'Companion writer unavailable');
  function assertRuntime() {
    if (!lease || !current() || realpathSync.native(ctx.profileDir) !== lease.profile)
      throwIpcError('PRECONDITION_FAILED', 'Companion writer changed');
    if ('assertDeliveryCurrent' in lease && typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  }
  const bindings = createBotResourcesCollabBindings({
    ...ctx.localDbAdmission, profileDir: ctx.profileDir, log: writer.log, assertRuntime,
    assertWritable() {
      ctx.localDbAdmission.assertWritable();
      assertRuntime();
      lease.assertCurrent();
    },
    makerMemory: () => manager ?? null,
    refreshCompanionResources(session) { assertRuntime(); return writer.refresh(session); },
    publish: ctx.publish,
    trustedWindow(call) {
      getHostDocumentLifetime(call);
      return 'other';
    },
  });
  return { current, bindings };
}

function lifecycleBinding(ctx: HostAssemblyContext): HostIpcBinding {
  return (args, request) => {
    const writer = ctx.botRecordsWriter;
    const { lifecycle: steps } = writer;
    const ownerStamp = { ...request.owner };
    const recentProjectChanged = (dir: string) =>
      ctx.publish({ type: 'plugin_push', channel: RECENT_WORKDIRS_CHANGED_CHANNEL, payload: { path: dir }, ownerStamp });
    return createHostBotLifecycleResources({
      ...ctx.localDbAdmission, profileDir: ctx.profileDir, admission: () => writer.lease(),
      documentRole: document => document === request.callerDocument ? 'other' : null,
      stopTask: (id, check) => writer.lifecycle.stopTask(id, check),
      closeTask: (id, check) => { check(); return writer.lifecycle.closeTask(id); },
      withTaskInputSuspended: (ids, work) => writer.lifecycle.withTaskInputSuspended(ids, work),
      restartRuntime: (id, check) => writer.lifecycle.restart(id, check),
      tasksChanged: steps.tasksChanged,
      finishRemovedTasks: (states, recycleWorktrees, check) => steps.finishRemovedTasks(request, states, recycleWorktrees, check),
      captureConnections: steps.captureConnections, prepareImportDeletion: steps.prepareImportDeletion, closeMemory: steps.closeMemory,
      retireCompanion: (id, _check, options) => steps.retireCompanion(id, options?.keepLocalProject === true),
      captureSchedules: () => writer.lifecycle.captureSchedules(),
      finishEnvironmentRemoval: steps.finishEnvironmentRemoval,
      async removeRecentProject(dir, check) { if (await steps.removeRecentProject(dir, check)) recentProjectChanged(dir); },
      notifyRecentProjectChanged: recentProjectChanged,
      removeWallpaper: id => steps.removeWallpaper(request, id),
      broadcastBotLifecycleChanged: payload => ctx.publish({ type: 'plugin_push', channel: lifecycleChanged, payload, ownerStamp }),
      broadcastBotRemoteResourceChanged: () => ctx.publish({ type: 'companion_roster_changed', ownerStamp }),
      log: writer.log,
    })[lifecycle]!(args, request);
  };
}

export const wave4BotRecordsFamily = {
  family: 'wave4-bot-records',
  ports: { botRecordsWriter: 'lazy' },
  nativeOwnerPushChannels: [
    MAKER_PUSH.BOT_READ_STATE_CHANGED,
    MAKER_PUSH.BOT_WORKBENCH_CHANGED,
    { channel: lifecycleChanged, stampedOnly: true },
  ],
  resultFields: {
    [channels[0]]: fields,
    [channels[1]]: fields,
    [memoryChannels[1]]: { 'result[]': { ...commonFields, preview: 'required' } },
    [memoryChannels[2]]: detail,
    [memoryChannels[3]]: detail,
    'local-db:bots:dm-thread:ensure': {
      'result|0': { ok: 'required', sessionId: 'required', created: 'required' },
      'result|1': { ok: 'required', errorCode: 'required', message: 'required' },
    },
    'local-db:bots:dm-thread:list': {
      'result[]': {
        sessionId: 'required', rootSessionId: 'required', rootClientId: 'required',
        replyCount: 'required', lastReplyAt: 'required', lastAssistantAt: 'required', createdAt: 'required',
      },
    },
    'local-db:bots:projects:set': BOT_RESOURCES_RESULT_FIELDS['local-db:bots:projects:list'],
    'local-db:bots:update': BOT_PROFILES_RESULT_FIELDS['local-db:bots:get'],
    'maker:bot-read-state': {
      result: { owner: 'required', instanceId: 'required', revision: 'required', positions: 'required', nextCursor: 'optional' },
      'result.owner': { dataOwnerId: 'required', generation: 'required' },
      'result.positions[]': { identity: 'required', initialAt: 'optional', ackAt: 'optional', legacyFloor: 'optional' },
      'result.positions[].identity|0': { kind: 'required', id: 'required' },
      'result.positions[].identity|1': { kind: 'required', deviceId: 'required', botId: 'required' },
    },
    'maker:companion-cloud:set-sync': COMPANION_CLOUD_RESULT_FIELDS['maker:companion-cloud:delete'],
    'maker:group-bot-settings:get': groupBotSettingsFields,
    'maker:group-bot-settings:resume-guests': groupBotSettingsFields,
    'maker:group-bot-settings:set': groupBotSettingsFields,
    [lifecycle]: { result: { botId: 'required', action: 'required', status: 'required', affected: 'required', warnings: 'optional' },
      'result.affected': affected },
  },
  replyChannels: [lifecycle, ...memoryChannels, ...channels, ...records],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  bind(ctx) {
    let scope: ReturnType<typeof captureBindings> | undefined;
    const bind = (channel: string): HostIpcBinding => (args, request) => {
      if (!scope?.current()) scope = captureBindings(ctx);
      return scope.bindings[channel]!(args, request);
    };
    const operation = (channel: typeof records[number]): HostIpcBinding => (args, request) => {
      const run = ctx.botRecordsWriter.operation(request, channel);
      if (!run) throwIpcError('PRECONDITION_FAILED', 'Original Host runtime unavailable');
      return run(args);
    };
    return { ...Object.fromEntries([...memoryChannels, ...channels].map(channel => [channel, bind(channel)])),
      ...Object.fromEntries(records.map(channel => [channel, operation(channel)])), [lifecycle]: lifecycleBinding(ctx) };
  },
} satisfies HostFamilyAssembly;
