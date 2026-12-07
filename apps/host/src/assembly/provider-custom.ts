import {
  createProviderSettingsQueues, providerCustomIpcBindings, type ProviderCustomDeps, type ProviderSettingsQueues,
} from '../ipc-bindings/provider-custom.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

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
  // A receipt is written only while the owner, its generation and the database the write was
  // admitted against are unchanged. The committed write stands either way; a hold alone does not
  // refuse its receipt (the write's own admission checks stop what has not been written).
  replyChannels: [
    'maker:provider:custom:create', 'maker:provider:custom:delete', 'maker:provider:custom:disconnect',
    'maker:provider:custom:update',
  ],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
};
