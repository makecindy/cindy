import type { createPluginTransferRoutes } from '../agent/wave4/plugin43/transfers.js';
import { PLUGIN_AUTHOR_RESULT_FIELDS, pluginAuthorIpcBindings, type PluginAuthorIpcDeps } from '../ipc-bindings/plugin-author.js';
import type { HostFamilyAssembly, HostOwnerIngressPorts } from './context.js';

export type HostPluginAuthorAssemblyPorts = Omit<PluginAuthorIpcDeps['pluginAuthor'], keyof HostOwnerIngressPorts | 'readTransfer'> & {
  transfers?: Pick<ReturnType<typeof createPluginTransferRoutes>, 'readTransfer'>;
};

declare module './family-ports.js' {
  interface HostFamilySources { readonly pluginAuthor: HostPluginAuthorAssemblyPorts; }
}

export const pluginAuthorFamily = {
  ports: { pluginAuthor: 'lazy' },
  family: 'plugin-author',
  resultFields: PLUGIN_AUTHOR_RESULT_FIELDS,
  bind: ctx => pluginAuthorIpcBindings({
    pluginAuthor: {
      ...ctx.pluginAuthor, ...ctx.ownerIngress,
      readTransfer: (method, id, request) => {
        const transfers = ctx.pluginAuthor?.transfers;
        return transfers ? transfers.readTransfer(method, id, request)
          : request.platformClient?.readPluginTransfer(method, id, request.signal);
      },
    },
    assertWritable: ctx.assertWritable,
    profileHoldGeneration: ctx.profileHoldGeneration,
  }),
} satisfies HostFamilyAssembly;
