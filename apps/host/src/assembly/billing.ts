import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { billingIpcBindings } from '../ipc-bindings/billing.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const [firstChannel, ...otherChannels] = (HOST_IPC_FAMILIES.billing ?? []).map(entry => entry.channel);
if (!firstChannel) throw new Error('Host IPC family billing has no channels to scope');

export const billingFamily: HostFamilyAssembly = {
  family: 'billing',
  resultFields: {},
  bind: ctx => billingIpcBindings(ctx.billing),
  replyChannels: [firstChannel, ...otherChannels],
  replyScope: () => captureReplyIdentity(),
};
