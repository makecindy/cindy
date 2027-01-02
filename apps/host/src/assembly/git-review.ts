import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { GIT_REVIEW_RESULT_FIELDS, gitReviewIpcBindings, type GitReviewReadDeps } from '../ipc-bindings/git-review.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources { readonly gitReview: Pick<GitReviewReadDeps, 'getWorktree' | 'getSshPool'>; }
}

export const gitReviewFamily = {
  ports: { gitReview: 'lazy' },
  family: 'git-review',
  resultFields: GIT_REVIEW_RESULT_FIELDS,
  bind: ctx => gitReviewIpcBindings({
    getWorktree: () => ctx.gitReview.getWorktree(),
    getSshPool: () => ctx.gitReview.getSshPool?.() ?? null,
  }),
  replyChannels: [
    'git-review:branch-diff', 'git-review:branch-diff:v2',
    'git-review:commit-diff', 'git-review:commit-diff:v2',
    'git-review:commits', 'git-review:commits:v2',
    'git-review:file-diff', 'git-review:file-diff:v2',
    'git-review:get', 'git-review:get:v2',
    'git-review:image-preview', 'git-review:image-preview:v2',
    'git-review:markdown-preview', 'git-review:markdown-preview:v2',
    'git-review:open-target', 'git-review:open-target:v2',
    'git-review:repos',
    'git-review:summary', 'git-review:summary:v2',
  ],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
} satisfies HostFamilyAssembly;
