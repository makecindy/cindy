import { realpathSync } from 'node:fs';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getHostDocumentLifetime } from '../ipc/document-lifetime.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';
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

const memoryChannels = ['local-db:bots:memory:delete', 'local-db:bots:memory:list', 'local-db:bots:memory:read', 'local-db:bots:memory:update', 'local-db:bots:memory:lesson', 'local-db:bots:memory:review'] as const;
const commonFields = { filename: 'required', type: 'required', title: 'required', updatedAt: 'required' } as const;
const detail = { result: { ...commonFields, body: 'required' } } as const;
const records = ['local-db:bots:projects:set', 'maker:companion-cloud:set-sync'] as const;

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
    review: writer.review,
    refreshCompanionResources(session) { assertRuntime(); return writer.refresh(session); },
    publish: ctx.publish,
    trustedWindow(call) {
      getHostDocumentLifetime(call);
      return 'other';
    },
  });
  return { current, bindings };
}

export const wave4BotRecordsFamily = {
  family: 'wave4-bot-records',
  ports: { botRecordsWriter: 'lazy' },
  resultFields: { [channels[0]]: fields, [channels[1]]: fields,
    [memoryChannels[1]]: { 'result[]': { ...commonFields, preview: 'required' } },
    [memoryChannels[2]]: detail, [memoryChannels[3]]: detail,
    [records[0]]: BOT_RESOURCES_RESULT_FIELDS['local-db:bots:projects:list'],
    [records[1]]: COMPANION_CLOUD_RESULT_FIELDS['maker:companion-cloud:delete'] },
  replyChannels: [...memoryChannels, ...channels, ...records],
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
      ...Object.fromEntries(records.map(channel => [channel, operation(channel)])) };
  },
} satisfies HostFamilyAssembly;
