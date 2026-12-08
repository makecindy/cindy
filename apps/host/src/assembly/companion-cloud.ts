import { HOST_IPC_FAMILIES, isCompanionCloudReadChannel } from '@cindy/maker-shared/host-ipc-registry';
import { COMPANION_CLOUD_RESULT_FIELDS, companionCloudBindings } from '../ipc-bindings/companion-cloud.js';
import type { HostFamilyAssembly } from './context.js';

const [first, ...rest] = HOST_IPC_FAMILIES['companion-cloud'].map(entry => entry.channel);

export const companionCloudAssembly = {
  family: 'companion-cloud',
  bind: ctx => companionCloudBindings(ctx.companionCloudReads),
  resultFields: COMPANION_CLOUD_RESULT_FIELDS,
  replyChannels: [first!, ...rest],
  replyScope: (ctx, channel) => ctx.companionCloudReads()?.captureReplyScope(isCompanionCloudReadChannel(channel)) ?? (() => false),
} satisfies HostFamilyAssembly;
