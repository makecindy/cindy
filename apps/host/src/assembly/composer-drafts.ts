import { COMPOSER_DRAFT_CHANGED_CHANNEL, COMPOSER_DRAFT_LIST_CHANNEL, COMPOSER_DRAFT_MUTATE_CHANNEL } from '@cindy/device-link';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { listHostComposerDrafts, mutateHostComposerDraft } from '../agent/composer-drafts.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

export const composerDraftsAssembly = {
  family: 'composer-drafts',
  ports: {},
  resultFields: {},
  nativeOwnerPushChannels: [COMPOSER_DRAFT_CHANGED_CHANNEL],
  replyChannels: [COMPOSER_DRAFT_LIST_CHANNEL, COMPOSER_DRAFT_MUTATE_CHANNEL],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  bind: ctx => ({
    [COMPOSER_DRAFT_LIST_CHANNEL]: () => listHostComposerDrafts(),
    [COMPOSER_DRAFT_MUTATE_CHANNEL]: ([mutation], request) => {
      const admit = captureHostTaskWriteAdmission(ctx.localDbAdmission, request);
      const assertCurrent = () => {
        admit();
        request.assertCallerAuthorized?.();
      };
      assertCurrent();
      return mutateHostComposerDraft(mutation, { caller: 'local' }, assertCurrent);
    },
  }),
} satisfies HostFamilyAssembly;
