import { getUserDataDir } from '../userDataPath.js';
import { captureOwnerStamp, readWorktreesForRead } from './worktreeStore.js';
import type { DetectCwdResp, DetectCwdResult, WorktreeMeta } from './types.js';

export function slowProject(entries: readonly WorktreeMeta[], root: string, ownerId: string): boolean {
  const recent = entries.filter(entry => entry?.baseRepo === root && entry.ownerStamp?.dataOwnerId === ownerId &&
    !entry.pendingCommit && !entry.backgroundCheckoutPending && !entry.ephemeral && !entry.sparseProfile &&
    typeof entry.creationMs === 'number' && Number.isFinite(entry.creationMs) && entry.creationMs > 0)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 5);
  return recent.filter(entry => entry.creationMs! >= 30_000).length > recent.length / 2;
}

export function detectCwdReply({ dubiousOwnership: _localOnly, ...reply }: DetectCwdResult): DetectCwdResp {
  return reply;
}

export function checkoutAdvice(result: DetectCwdResult): DetectCwdResult {
  if (!result.isGitRepo || result.isInsideWorktree || !result.repoRoot) return result;
  let slow = false;
  try {
    const owner = captureOwnerStamp().dataOwnerId;
    if (owner) slow = slowProject(readWorktreesForRead(getUserDataDir()), result.repoRoot, owner);
  } catch {
    slow = false;
  }
  return { ...result, supportsOnDemand: true, ...(slow ? { recommendOnDemand: true } : {}) };
}
