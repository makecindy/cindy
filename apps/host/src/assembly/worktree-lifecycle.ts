import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { WORKTREE_LIFECYCLE_RESULT_FIELDS, worktreeLifecycleIpcBindings } from '../ipc-bindings/worktree-lifecycle.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const worktreeLifecycleFamily: HostFamilyAssembly = {
  family: 'worktree-lifecycle',
  resultFields: WORKTREE_LIFECYCLE_RESULT_FIELDS,
  bind: ctx => worktreeLifecycleIpcBindings({ writes: ctx.worktreeWrites }),
  replyChannels: ['worktree:create', 'worktree:cancel-precreated', 'worktree:discard-precreated'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
};
