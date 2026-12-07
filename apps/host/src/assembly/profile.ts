import { captureProfileReplyScope, PROFILE_RESULT_FIELDS, profileIpcBindings } from '../ipc-bindings/profile.js';
import { PROFILE_UPDATE_CHANNEL } from '@cindy/maker-shared/host-ipc-registry';
import type { HostFamilyAssembly } from './context.js';

export const profileFamily: HostFamilyAssembly = {
  family: 'profile',
  replyChannels: [PROFILE_UPDATE_CHANNEL],
  replyScope: ctx => captureProfileReplyScope(ctx.profile),
  resultFields: PROFILE_RESULT_FIELDS,
  bind: ctx => profileIpcBindings(ctx.profile),
};
