import { getNewMakerWorktreeBranchPreference } from '../maker-host/newMakerWorktreeBranchPreferenceCache.js';
import {
  resolveExplicitSourceRef,
  resolveFreshSourceBranch,
  resolvePreferredSourceRef,
} from '../worktree/freshBase.js';
import type { HandoffSourceResolvers } from './handoffWorktree.js';

export const handoffSourceResolvers: HandoffSourceResolvers = {
  resolveFreshSource: (baseRepo, fallback) => resolveFreshSourceBranch(baseRepo, fallback),
  resolveExplicitSource: (baseRepo, ref) => resolveExplicitSourceRef(baseRepo, ref),
  getPreferredSourceBranch: (baseRepo) => getNewMakerWorktreeBranchPreference(baseRepo)?.sourceBranch,
  resolvePreferredSource: (baseRepo, preferred) => resolvePreferredSourceRef(baseRepo, preferred),
};
