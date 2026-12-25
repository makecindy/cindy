import { HOST_IPC_FAMILIES } from '@cindy/maker-shared/host-ipc-registry';
import { billingIpcBindings, type HostBillingPorts } from '../ipc-bindings/billing.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const [firstChannel, ...otherChannels] = (HOST_IPC_FAMILIES.billing ?? []).map(entry => entry.channel);
if (!firstChannel) throw new Error('Host IPC family billing has no channels to scope');

declare module './family-ports.js' {
  interface HostFamilySources { readonly billing?: HostBillingPorts; }
  interface HostFamilyPorts { readonly billing: HostBillingPorts | undefined; }
}

export const billingFamily = {
  ports: { billing: 'lazy' },
  family: 'billing',
  resultFields: { 'billing:open-subscription-portal': { result: { url: 'required' } } },
  bind: ctx => billingIpcBindings(ctx.billing),
  replyChannels: [firstChannel, ...otherChannels],
  replyScope: () => captureReplyIdentity(),
} satisfies HostFamilyAssembly;
