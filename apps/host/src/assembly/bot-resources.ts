import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { BOT_RESOURCES_RESULT_FIELDS, createHostBotResources, type HostBotResourcePorts } from '../ipc-bindings/bot-resources.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export type HostBotResourceAssemblyPorts = Omit<HostBotResourcePorts, 'profileDir' | 'assertWritable'>;
const services = new WeakMap<HostAssemblyContext, ReturnType<typeof createHostBotResources>>();

function resources(ctx: HostAssemblyContext) {
  let service = services.get(ctx);
  if (!service) {
    service = createHostBotResources({ ...ctx.botResources, profileDir: ctx.profileDir, assertWritable: ctx.assertWritable });
    services.set(ctx, service);
  }
  return service;
}

export const botResourcesFamily: HostFamilyAssembly = {
  family: 'bot-resources',
  resultFields: BOT_RESOURCES_RESULT_FIELDS,
  bind: ctx => resources(ctx).bindings,
  replyChannels: [
    'local-db:bots:memory:list', 'local-db:bots:memory:read', 'local-db:bots:memory:update', 'local-db:bots:memory:delete',
    'local-db:bots:skills:core', 'local-db:bots:skills:list', 'local-db:bots:skills:read',
    'local-db:bots:skills:save', 'local-db:bots:skills:set-enabled', 'local-db:bots:skills:delete',
  ],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
};

export const migrateAssembledBotResources = (ctx: HostAssemblyContext) => resources(ctx).migrateOwner();
