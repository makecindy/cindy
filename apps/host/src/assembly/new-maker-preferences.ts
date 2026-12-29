import { requireBranchPreferenceBaseRepo } from '../../../desktop/src/main/maker-ipc/newMakerWorktreeBranchPreferenceHandler.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { getNewMakerWorktreeBranchPreference } from '../agent/worktree-branch-preferences.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const BRANCH_PREF_GET = 'maker:get-new-maker-worktree-branch-pref';

export const newMakerPreferencesAssembly = {
  family: 'new-maker-preferences',
  replyChannels: [BRANCH_PREF_GET],
  replyScope: () => captureReplyIdentity(),
  resultFields: { [BRANCH_PREF_GET]: { result: { baseRepo: 'required', sourceBranch: 'required', revision: 'required' } } },
  bind: ctx => ({
    [BRANCH_PREF_GET]: ([value], request) => {
      const baseRepo = requireBranchPreferenceBaseRepo(value);
      const { dataOwnerId, ownerGeneration } = request.owner;
      const current = () => {
        const stamp = ctx.localDbAdmission.readOwnerStamp();
        return stamp.dataOwnerId === dataOwnerId && stamp.ownerGeneration === ownerGeneration
          && !ctx.localDbAdmission.isOwnerBoundaryPending();
      };
      if (!current()) throwIpcError('OWNER_CHANGED', 'Account changed');
      request.registerReplyCheck?.(current);
      return getNewMakerWorktreeBranchPreference(baseRepo);
    },
  }),
} satisfies HostFamilyAssembly;
