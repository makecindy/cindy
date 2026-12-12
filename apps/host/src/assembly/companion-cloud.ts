import { HOST_IPC_FAMILIES, isCompanionCloudReadChannel } from '@cindy/maker-shared/host-ipc-registry';
import { COMPANION_CLOUD_RESULT_FIELDS, companionCloudBindings, type CompanionCloudReadPort } from '../ipc-bindings/companion-cloud.js';
import type { HostFamilyAssembly } from './context.js';

const [first, ...rest] = HOST_IPC_FAMILIES['companion-cloud'].map(entry => entry.channel);

declare module './family-ports.js' {
  interface HostFamilySources { readonly companionCloudReads?: () => CompanionCloudReadPort | undefined; }
  interface HostFamilyPorts { readonly companionCloudReads: () => CompanionCloudReadPort | undefined; }
}

export const companionCloudAssembly = {
  ports: { companionCloudReads: s => () => s.companionCloudReads?.() },
  family: 'companion-cloud',
  bind: ctx => companionCloudBindings(ctx.companionCloudReads),
  resultFields: COMPANION_CLOUD_RESULT_FIELDS,
  replyChannels: [first!, ...rest],
  replyScope: (ctx, channel) => ctx.companionCloudReads()?.captureReplyScope(isCompanionCloudReadChannel(channel)) ?? (() => false),
} satisfies HostFamilyAssembly;
