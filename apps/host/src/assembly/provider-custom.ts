import {
  createProviderSettingsQueues, providerCustomIpcBindings, type ProviderCustomDeps, type ProviderSettingsQueues,
} from '../ipc-bindings/provider-custom.js';
import type { HostFamilyAssembly } from './context.js';

/**
 * The custom provider family's ports. The write admission is the context's own; the settings
 * queues are the model settings family's (main.ts hostProviderSettings), so a provider change and a
 * model toggle never interleave their writes.
 */
export type HostProviderCustomAssemblyPorts = Omit<ProviderCustomDeps, 'assertWritable'> & {
  providerSettingsQueues: ProviderSettingsQueues;
};

export const providerCustomFamily: HostFamilyAssembly = {
  family: 'provider-custom',
  resultFields: {},
  bind: (ctx) => {
    // A context built without these ports (a test of other families) binds handlers that refuse when called.
    const ports = ctx.providerCustom as HostProviderCustomAssemblyPorts | undefined;
    return providerCustomIpcBindings(
      { ...(ports as HostProviderCustomAssemblyPorts), assertWritable: () => ctx.assertWritable() },
      ports?.providerSettingsQueues ?? createProviderSettingsQueues(),
    );
  },
};
