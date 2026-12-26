import {
  createProviderSettingsQueues, providerCustomIpcBindings, type ProviderCustomDeps, type ProviderSettingsQueues,
} from '../ipc-bindings/provider-custom.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export type HostProviderCustomAssemblyPorts = Omit<ProviderCustomDeps, 'assertWritable'> & {
  providerSettingsQueues: ProviderSettingsQueues;
};

declare module './family-ports.js' {
  interface HostFamilySources { readonly providerCustom: HostProviderCustomAssemblyPorts; }
}

export const providerCustomFamily = {
  ports: { providerCustom: 'lazy' },
  family: 'provider-custom',
  resultFields: {},
  bind: (ctx) => {
    const ports = ctx.providerCustom as HostProviderCustomAssemblyPorts | undefined;
    return providerCustomIpcBindings(
      { ...(ports as HostProviderCustomAssemblyPorts), assertWritable: () => ctx.assertWritable() },
      ports?.providerSettingsQueues ?? createProviderSettingsQueues(),
      (caller, receipt, id, agent) => ctx.providerDocument(caller).diagnostics.consumeListingReceipt(caller, receipt, id, agent),
    );
  },
  replyChannels: [
    'maker:provider:custom:create', 'maker:provider:custom:delete', 'maker:provider:custom:disconnect',
    'maker:provider:custom:update',
  ],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
} satisfies HostFamilyAssembly;
