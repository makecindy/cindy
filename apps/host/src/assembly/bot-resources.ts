import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { BOT_RESOURCES_RESULT_FIELDS, createHostBotResources, type HostBotResourcePorts } from '../ipc-bindings/bot-resources.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export type HostBotResourceAssemblyPorts = Omit<HostBotResourcePorts, 'profileDir' | 'assertWritable'>;

declare module './family-ports.js' {
  interface HostFamilySources { readonly botResources: HostBotResourceAssemblyPorts; }
}

const services = new WeakMap<HostAssemblyContext, ReturnType<typeof createHostBotResources>>();

function resources(ctx: HostAssemblyContext) {
  let service = services.get(ctx);
  if (!service) {
    service = createHostBotResources({
      ...ctx.botResources,
      profileDir: ctx.profileDir,
      assertWritable: ctx.assertWritable,
      publish: ctx.publish,
    });
    services.set(ctx, service);
  }
  return service;
}

export const botResourcesFamily = {
  family: 'bot-resources',
  ports: { botResources: 'lazy' },
  resultFields: BOT_RESOURCES_RESULT_FIELDS,
  bind: ctx => resources(ctx).bindings,
  replyChannels: [
    'maker:bot-delegations:list', 'local-db:bots:projects:list',
    'local-db:bots:skills:core', 'local-db:bots:skills:list', 'local-db:bots:skills:list-for-sync', 'local-db:bots:skills:read',
    'local-db:bots:skills:save', 'local-db:bots:skills:set-enabled', 'local-db:bots:skills:delete',
    'local-db:bots:tasks:set-owner',
  ],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
} satisfies HostFamilyAssembly;

export const migrateAssembledBotResources = (ctx: HostAssemblyContext) => resources(ctx).migrateOwner();
