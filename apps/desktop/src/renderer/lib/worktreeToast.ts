import { toast } from './toast';
import type { WorktreeError } from './worktree.types';
import { i18n } from '@/i18n';

const KIND_TO_KEY: Record<WorktreeError['kind'], string> = {
  'permission-denied': 'permissionDenied',
  'git-crypt-locked': 'gitCryptLocked',
  'dubious-ownership': 'dubiousOwnership',
  'lfs-error': 'lfsError',
  'not-a-git-repo': 'notAGitRepo',
  'git-not-installed': 'gitNotInstalled',
  unknown: 'unknown',
};

export function showWorktreeError(err: WorktreeError): void {
  const key = KIND_TO_KEY[err.kind];
  const title = err.message?.trim() || i18n.t(`logic.worktree.title.${key}`);
  const hint =
    err.hint?.trim() ||
    (err.kind === 'unknown' && err.rawStderr?.trim()) ||
    i18n.t(`logic.worktree.hint.${key}`);
  const message = hint ? `${title} — ${hint}` : title;
  toast.error(message);
}
