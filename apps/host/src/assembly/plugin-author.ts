import { PLUGIN_AUTHOR_RESULT_FIELDS, pluginAuthorIpcBindings, type PluginAuthorIpcDeps } from '../ipc-bindings/plugin-author.js';
import type { HostFamilyAssembly, HostOwnerIngressPorts } from './context.js';

export type HostPluginAuthorAssemblyPorts = Omit<PluginAuthorIpcDeps['pluginAuthor'], keyof HostOwnerIngressPorts>;

declare module './family-ports.js' {
  interface HostFamilySources { readonly pluginAuthor: HostPluginAuthorAssemblyPorts; }
}

export const pluginAuthorFamily = {
  ports: { pluginAuthor: 'lazy' },
  family: 'plugin-author',
  resultFields: PLUGIN_AUTHOR_RESULT_FIELDS,
  bind: ctx => pluginAuthorIpcBindings({
    pluginAuthor: { ...ctx.pluginAuthor, ...ctx.ownerIngress },
    assertWritable: ctx.assertWritable,
    profileHoldGeneration: ctx.profileHoldGeneration,
  }),
} satisfies HostFamilyAssembly;
