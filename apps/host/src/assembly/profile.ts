import { PROFILE_RESULT_FIELDS } from '../ipc-bindings/profile.js';
import { PROFILE_UPDATE_CHANNEL } from '@cindy/maker-shared/host-ipc-registry';
import type { HostFamilyAssembly } from './context.js';

export const profileFamily: HostFamilyAssembly = {
  family: 'profile',
  replyChannels: [PROFILE_UPDATE_CHANNEL],
  replyScope: ctx => ctx.profile.captureReplyScope(),
  resultFields: PROFILE_RESULT_FIELDS,
  bind: ctx => ctx.profile.bindings,
};
