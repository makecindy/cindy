import { PLUGIN_AUTHOR_RESULT_FIELDS, pluginAuthorIpcBindings, type PluginAuthorIpcDeps } from '../ipc-bindings/plugin-author.js';
import type { HostFamilyAssembly, HostOwnerIngressPorts } from './context.js';

export type HostPluginAuthorAssemblyPorts = Omit<PluginAuthorIpcDeps['pluginAuthor'], keyof HostOwnerIngressPorts>;

export const pluginAuthorFamily: HostFamilyAssembly = {
  family: 'plugin-author',
  resultFields: PLUGIN_AUTHOR_RESULT_FIELDS,
  bind: ctx => pluginAuthorIpcBindings({
    pluginAuthor: { ...ctx.pluginAuthor, ...ctx.ownerIngress },
    assertWritable: ctx.assertWritable,
    profileHoldGeneration: ctx.profileHoldGeneration,
  }),
};
