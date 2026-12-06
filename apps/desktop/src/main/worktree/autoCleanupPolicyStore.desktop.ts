/** Desktop binding of the shared auto-cleanup policy store (electron-store). */
import Store from 'electron-store';
import {
  configureWorktreeAutoCleanupPolicyStore,
  type WorktreeAutoCleanupPolicyStore,
} from './autoCleanupPolicyCore.js';
import type { WorktreeAutoCleanupPolicyPatch } from '../../shared/worktreeWorkspaceClutter';

let store: Store<{ overrides: WorktreeAutoCleanupPolicyPatch }> | undefined;
const getStore = () => store ??= new Store<{ overrides: WorktreeAutoCleanupPolicyPatch }>({
  name: 'worktree-cleanup-policy',
  defaults: { overrides: {} },
  schema: {
    overrides: { type: 'object' },
  },
  clearInvalidConfig: true,
});

const backend: WorktreeAutoCleanupPolicyStore = {
  get: (key, defaultValue) => getStore().get(key, defaultValue),
  set: (key, value) => getStore().set(key, value),
};

configureWorktreeAutoCleanupPolicyStore(backend);
