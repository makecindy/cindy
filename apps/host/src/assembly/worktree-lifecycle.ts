import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import {
  WORKTREE_LIFECYCLE_RESULT_FIELDS, worktreeLifecycleIpcBindings, type HostWorktreeWritePorts,
} from '../ipc-bindings/worktree-lifecycle.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly worktreeWrites: HostWorktreeWritePorts; }
}

export const worktreeLifecycleFamily = {
  ports: { worktreeWrites: 'lazy' },
  family: 'worktree-lifecycle',
  resultFields: WORKTREE_LIFECYCLE_RESULT_FIELDS,
  bind: ctx => worktreeLifecycleIpcBindings({ writes: ctx.worktreeWrites }),
  replyChannels: [
    'worktree:create', 'worktree:cancel-precreated', 'worktree:dependencies:control', 'worktree:dependencies:status',
    'worktree:discard-precreated',
  ],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
} satisfies HostFamilyAssembly;

export { createWorktreeMaintenanceCore as assembleWorktreeMaintenance } from '../agent/maintenance/worktreeMaintenanceCore.js';
