import type { HandoffSourceResolvers } from '../../../desktop/src/main/maker-ipc/handoffWorktree.js';
import {
  resolveExplicitSourceRef,
  resolveFreshSourceBranch,
  resolvePreferredSourceRef,
} from '../../../desktop/src/main/worktree/freshBase.js';
import { getNewMakerWorktreeBranchPreference } from './worktree-branch-preferences.js';

export const hostHandoffSourceResolvers: HandoffSourceResolvers = {
  resolveFreshSource: (baseRepo, fallback) => resolveFreshSourceBranch(baseRepo, fallback),
  resolveExplicitSource: (baseRepo, ref) => resolveExplicitSourceRef(baseRepo, ref),
  getPreferredSourceBranch: async (baseRepo) =>
    (await getNewMakerWorktreeBranchPreference(baseRepo))?.sourceBranch,
  resolvePreferredSource: (baseRepo, preferred) => resolvePreferredSourceRef(baseRepo, preferred),
};
