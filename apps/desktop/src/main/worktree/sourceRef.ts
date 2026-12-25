export const MAX_WORKTREE_SOURCE_REF_LENGTH = 1024;

export type WorktreeSourceRefCheck =
  | { ok: true; value: string }
  | { ok: false; message: string };

export function checkWorktreeSourceRef(ref: string | null | undefined): WorktreeSourceRefCheck {
  if (typeof ref !== 'string') return { ok: false, message: 'source branch must be a string' };
  const value = ref.trim();
  if (!value) return { ok: false, message: 'source branch must not be empty' };
  if (value.length > MAX_WORKTREE_SOURCE_REF_LENGTH) {
    return {
      ok: false,
      message: `source branch must be at most ${MAX_WORKTREE_SOURCE_REF_LENGTH} characters`,
    };
  }
  if (value.startsWith('-')) return { ok: false, message: 'source branch must not start with "-"' };
  if (Array.from(value).some((character) => character.charCodeAt(0) < 32)) {
    return { ok: false, message: 'source branch must not contain control characters' };
  }
  return { ok: true, value };
}

export function displaySourceBranchName(ref: string): string {
  return ref.trim().replace(/^refs\/heads\//, '').replace(/^refs\/remotes\//, '');
}

export function checkWorktreeBaseRefArg(
  baseRef: string | undefined,
  useWorktree: boolean | undefined,
): { ok: true; value: string | undefined } | { ok: false; message: string } {
  if (baseRef === undefined) return { ok: true, value: undefined };
  if (!useWorktree) return { ok: false, message: 'base_ref requires use_worktree=true.' };
  const checked = checkWorktreeSourceRef(baseRef);
  return checked.ok
    ? { ok: true, value: checked.value }
    : { ok: false, message: `base_ref ${checked.message}.` };
}
