import fs from 'node:fs';
import { COMPOSER_DRAFT_LIST_CHANNEL, COMPOSER_DRAFT_MUTATE_CHANNEL } from '@cindy/device-link';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { listHostComposerDrafts, mutateHostComposerDraft, pinHostComposerDraftProfile } from '../agent/composer-drafts.js';
import {
  assertHostTaskOwner, captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps,
} from '../agent/provisional-session-commit.js';
import { composerDraftsAssembly } from './composer-drafts.js';
import type { HostFamilyAssembly } from './context.js';
import type { HostIpcBinding } from '../ipc-bindings/index.js';

function pinProfileRoot(root: string): () => void {
  const identity = () => {
    try {
      const real = fs.realpathSync.native(root);
      const stat = fs.statSync(real, { bigint: true });
      return stat.isDirectory() && stat.ino ? `${real}\0${stat.dev}:${stat.ino}` : null;
    } catch {
      return null;
    }
  };
  const pinned = identity();
  if (!pinned) throwIpcError('PRECONDITION_FAILED', 'Composer drafts profile is unavailable');
  return () => {
    if (identity() !== pinned) throwIpcError('PRECONDITION_FAILED', 'Composer drafts profile changed');
  };
}

export function bindComposerDraftsSingleWriter(
  admission: HostTaskWriteAdmissionDeps,
  profileRoot: string,
): Record<string, HostIpcBinding> {
  const assertRoot = pinProfileRoot(profileRoot);
  pinHostComposerDraftProfile(profileRoot);
  return {
    [COMPOSER_DRAFT_LIST_CHANNEL]: async () => {
      assertRoot();
      return listHostComposerDrafts();
    },
    [COMPOSER_DRAFT_MUTATE_CHANNEL]: async ([mutation], request) => {
      const admit = captureHostTaskWriteAdmission(admission, request);
      const check = () => {
        admit();
        assertRoot();
        request.assertCallerAuthorized?.();
      };
      check();
      const result = await mutateHostComposerDraft(mutation, { caller: 'local' }, check);
      assertHostTaskOwner(admission, request.owner);
      request.assertCallerAuthorized?.();
      return result;
    },
  };
}

export const composerDraftsStage5Assembly = {
  ...composerDraftsAssembly,
  bind: ctx => bindComposerDraftsSingleWriter(ctx.localDbAdmission, getUserDataDir()),
} satisfies HostFamilyAssembly;
