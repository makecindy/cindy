import type { HandoffProvisioningService } from './handoffProvisioning.js';
import path from 'node:path';
import { WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS, WORKTREE_DIRECT_CLEANUP_MAX_PATHS, type WorktreeAutoCleanupPolicyPatch } from '../../shared/worktreeWorkspaceClutter.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';

export function parseWorktreeCleanup(input: unknown) {
  const body = requireObject(input);
  const baseRepo = requireString(body.baseRepo, 'baseRepo');
  if (!path.isAbsolute(baseRepo) || baseRepo.length > 32768 || baseRepo.includes('\0')) {
    throwIpcError('INVALID_PARAMS', 'Invalid repository path');
  }
  const rawPaths = body.paths;
  if (!Array.isArray(rawPaths) || rawPaths.length === 0 || rawPaths.length > WORKTREE_DIRECT_CLEANUP_MAX_PATHS) {
    throwIpcError('INVALID_PARAMS', 'paths must be a non-empty array');
  }
  const paths: string[] = [];
  for (const p of rawPaths) {
    if (typeof p !== 'string' || !path.isAbsolute(p) || p.length > 32768 || p.includes('\0')) {
      throwIpcError('INVALID_PARAMS', 'Invalid worktree path');
    }
    paths.push(p);
  }
  const allowUnpushed = body.allowUnpushed === true;
  const force = body.force === true;
  const deleteMergedBranches = body.deleteMergedBranches !== false;
  return { baseRepo, paths, allowUnpushed, force, deleteMergedBranches };
}

export function parseWorktreePolicy(input: unknown) {
  const body = requireObject(input);
  const patch: WorktreeAutoCleanupPolicyPatch = {};
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be boolean');
    patch.enabled = body.enabled;
  }
  if (body.idleDays !== undefined) {
    if (
      typeof body.idleDays !== 'number' ||
      !(WORKTREE_AUTO_CLEANUP_DAYS_OPTIONS as readonly number[]).includes(body.idleDays)
    ) {
      throwIpcError('INVALID_PARAMS', 'idleDays must be 7, 14, or 30');
    }
    patch.idleDays = body.idleDays as import('../../shared/worktreeWorkspaceClutter').WorktreeAutoCleanupDays;
  }
  if (body.deleteMergedBranches !== undefined) {
    if (typeof body.deleteMergedBranches !== 'boolean') {
      throwIpcError('INVALID_PARAMS', 'deleteMergedBranches must be boolean');
    }
    patch.deleteMergedBranches = body.deleteMergedBranches;
  }
  return patch;
}

export async function retryWorktreeProvisioning(
  sessionId: unknown,
  getService: () => HandoffProvisioningService | null | Promise<HandoffProvisioningService | null>,
  assertCurrent?: () => void,
) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) throwIpcError('INVALID_PARAMS', 'sessionId required');
  const service = await getService();
  if (!service) throwIpcError('PRECONDITION_FAILED', 'Worktree provisioning service is not ready');
  assertCurrent?.();
  return assertCurrent ? service.retryProvisioning(sessionId.trim(), assertCurrent) : service.retryProvisioning(sessionId.trim());
}
