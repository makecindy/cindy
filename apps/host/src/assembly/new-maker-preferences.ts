import { requireBranchPreferenceBaseRepo } from '../../../desktop/src/main/maker-ipc/newMakerWorktreeBranchPreferenceHandler.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  getHostNewMakerDefaultsByVendor,
  getHostNewMakerDraftSnapshot,
  importHostNewMakerDefaultsFromWindow,
  syncHostNewMakerDefaultsFromWindow,
} from '../agent/remote-draft-preferences.js';
import { getNewMakerWorktreeBranchPreference } from '../agent/worktree-branch-preferences.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

const BRANCH_PREF_GET = 'maker:get-new-maker-worktree-branch-pref';
const DEFAULTS_GET = 'maker:new-maker-defaults:get-snapshot';
const DEFAULTS_IMPORT = 'maker:new-maker-defaults:import-window';
const DEFAULTS_SYNC = 'maker:sync-new-maker-draft';

function guardOwner(
  ctx: HostAssemblyContext,
  request: { owner: { dataOwnerId: string | null; ownerGeneration: number }; registerReplyCheck?: (check: () => boolean) => void },
): () => boolean {
  const { dataOwnerId, ownerGeneration } = request.owner;
  const current = () => {
    const stamp = ctx.localDbAdmission.readOwnerStamp();
    return stamp.dataOwnerId === dataOwnerId && stamp.ownerGeneration === ownerGeneration
      && !ctx.localDbAdmission.isOwnerBoundaryPending();
  };
  if (!current()) throwIpcError('OWNER_CHANGED', 'Account changed');
  request.registerReplyCheck?.(current);
  return current;
}

export const newMakerPreferencesAssembly = {
  family: 'new-maker-preferences',
  replyChannels: [BRANCH_PREF_GET, DEFAULTS_GET, DEFAULTS_IMPORT],
  replyScope: () => captureReplyIdentity(),
  resultFields: { [BRANCH_PREF_GET]: { result: { baseRepo: 'required', sourceBranch: 'required', revision: 'required' } } },
  bind: ctx => ({
    [BRANCH_PREF_GET]: ([value], request) => {
      const baseRepo = requireBranchPreferenceBaseRepo(value);
      guardOwner(ctx, request);
      return getNewMakerWorktreeBranchPreference(baseRepo);
    },
    [DEFAULTS_GET]: (_args, request) => {
      guardOwner(ctx, request);
      return getHostNewMakerDraftSnapshot();
    },
    [DEFAULTS_IMPORT]: async ([snapshot], request) => {
      const current = guardOwner(ctx, request);
      const assertWritable = () => {
        if (!current()) throwIpcError('OWNER_CHANGED', 'Account changed');
        ctx.assertWritable();
      };
      const result = await importHostNewMakerDefaultsFromWindow(snapshot, assertWritable);
      if (result.changed && current()) {
        ctx.publish({
          type: 'new_maker_defaults_changed',
          defaults: await getHostNewMakerDefaultsByVendor(),
          ownerStamp: ctx.localDbAdmission.readOwnerStamp(),
        });
      }
      return result.snapshot;
    },
    [DEFAULTS_SYNC]: async ([snapshot], request) => {
      const current = guardOwner(ctx, request);
      const assertWritable = () => {
        if (!current()) throwIpcError('OWNER_CHANGED', 'Account changed');
        ctx.assertWritable();
      };
      assertWritable();
      await syncHostNewMakerDefaultsFromWindow(snapshot, assertWritable);
      if (current()) {
        ctx.publish({
          type: 'new_maker_defaults_changed',
          defaults: await getHostNewMakerDefaultsByVendor(),
          ownerStamp: ctx.localDbAdmission.readOwnerStamp(),
        });
      }
    },
  }),
} satisfies HostFamilyAssembly;
