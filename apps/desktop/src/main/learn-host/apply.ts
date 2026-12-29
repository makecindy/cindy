import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { ownerScopedUserDataPath } from '../appSessionState';
import { createLogger, maskPath } from '../logger';
import { getCurrentDataOwnerId, getCurrentUserId } from '../authManager';
import {
  assertGhostSkillProjectionBoundaryStableForOwner,
  withSharedGlobalSkillProjectionMutation,
} from '../authBoundaryQuarantine.js';
import { registryService } from '../skillhub/registry';
import { computeFolderHash } from '../skillhub/folderHash';
import { ensureSymlinkToShared } from '../skillhub/installService';
import { prepareSharedGlobalSkillLinks, shouldProjectToClaudeSkills } from '../maker-host/shared-global-skills.js';
import { inspectSharedSkill, isLearnDirectory, learnEntry } from './diff';
import { stripUnreviewedEntries } from './staging';
import type { LearnProvenance } from '../../shared/learnTypes';

const log = createLogger('learn-host:apply');

const rand = (): string => crypto.randomBytes(4).toString('hex');

function globalSkillsDir(): string {
  return path.join(os.homedir(), '.agents', 'skills');
}

function learnBackupsRoot(): string {
  return ownerScopedUserDataPath('learn', 'backups');
}

async function moveDir(
  src: string,
  dst: string,
  opts?: { preserveDstOnSrcRemovalFailure?: boolean },
): Promise<void> {
  try {
    await fs.promises.rename(src, dst);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EXDEV') throw err;
  }
  try {
    await fs.promises.cp(src, dst, { recursive: true });
  } catch (cpErr) {
    await fs.promises.rm(dst, { recursive: true, force: true }).catch(() => undefined);
    throw cpErr;
  }
  try {
    await fs.promises.rm(src, { recursive: true, force: true });
  } catch (rmErr) {
    if (opts?.preserveDstOnSrcRemovalFailure) {
      log.warn(`moveDir: src removal failed after full copy, keeping dst; residue at ${maskPath(src)}:`, rmErr);
      return;
    }
    await fs.promises.rm(dst, { recursive: true, force: true }).catch(() => undefined);
    throw rmErr;
  }
}

export interface ApplyProposalParams {
  proposalDir: string;
  skillName: string;
  provenance: LearnProvenance;
}

export interface ApplyProposalResult {
  name: string;
  absolutePath: string;
  replacedBackupPath?: string;
}

export async function applyProposal(params: ApplyProposalParams, context?: { recheckTarget(): Promise<void> }): Promise<ApplyProposalResult> {
  const { proposalDir, skillName, provenance } = params;
  const finalDir = path.join(globalSkillsDir(), skillName);
  const claudeLink = path.join(os.homedir(), '.claude', 'skills', skillName);
  const codexLink = path.join(os.homedir(), '.codex', 'skills', skillName);
  await fs.promises.mkdir(globalSkillsDir(), { recursive: true });

  let replaceDir: string | null = null;
  let claudeRealDirBackup: string | null = null;
  let codexRealDirBackup: string | null = null;
  let finalDirCreated = false;
  const rollback = async (): Promise<void> => {
    if (finalDirCreated) {
      await moveDir(finalDir, proposalDir, { preserveDstOnSrcRemovalFailure: true }).catch((err) => {
        log.error('rollback: move finalDir back to staging failed:', err);
      });
      finalDirCreated = false;
    }
    if (replaceDir) {
      await fs.promises.rename(replaceDir, finalDir).catch((err) => {
        log.error('rollback: restore replaced dir failed:', err);
      });
      replaceDir = null;
    }
    if (claudeRealDirBackup) {
      await fs.promises.rm(claudeLink, { recursive: true, force: true }).catch((err) => {
        log.error('rollback: remove claude symlink failed:', err);
      });
      await moveDir(claudeRealDirBackup, claudeLink, { preserveDstOnSrcRemovalFailure: true }).catch((err) => {
        log.error('rollback: restore claude real dir failed:', err);
      });
      claudeRealDirBackup = null;
    }
    if (codexRealDirBackup) {
      await fs.promises.rm(codexLink, { recursive: true, force: true }).catch((err) => {
        log.error('rollback: remove codex symlink failed:', err);
      });
      await moveDir(codexRealDirBackup, codexLink).catch((err) => {
        log.error('rollback: restore codex real dir failed:', err);
      });
      codexRealDirBackup = null;
    }
  };

  const hasClaude = await isLearnDirectory(claudeLink);
  const hasCodex = await isLearnDirectory(codexLink);
  const shared = await inspectSharedSkill(finalDir);
  await context?.recheckTarget();
  if (hasClaude) {
    claudeRealDirBackup = path.join(learnBackupsRoot(), `${skillName}-claude-${Date.now()}`);
    await fs.promises.mkdir(learnBackupsRoot(), { recursive: true });
    try {
      await moveDir(claudeLink, claudeRealDirBackup);
    } catch (err) {
      claudeRealDirBackup = null;
      throw err;
    }
    log.info(`moved real claude-side skill dir to backup: ${maskPath(claudeRealDirBackup)}`);
  }

  if (hasCodex) {
    codexRealDirBackup = path.join(learnBackupsRoot(), `${skillName}-codex-${Date.now()}`);
    try {
      await fs.promises.mkdir(learnBackupsRoot(), { recursive: true });
      await moveDir(codexLink, codexRealDirBackup);
    } catch (err) {
      codexRealDirBackup = null;
      await rollback();
      throw err;
    }
    log.info(`moved real codex-side skill dir to backup: ${maskPath(codexRealDirBackup)}`);
  }

  try {
    const current = await learnEntry(finalDir);
    if (current?.ino !== shared?.ino || current?.dev !== shared?.dev || current?.birthtimeMs !== shared?.birthtimeMs) {
      throw new Error('shared skill changed during installation');
    }
    if (shared) {
      replaceDir = path.join(path.dirname(finalDir), `.xdt-replacing-learn-${skillName}-${rand()}`);
      await fs.promises.rename(finalDir, replaceDir);
    }
  } catch (err) {
    await rollback();
    throw err;
  }
  try {
    await stripUnreviewedEntries(proposalDir);
    await moveDir(proposalDir, finalDir);
    finalDirCreated = true;
    await stripUnreviewedEntries(finalDir);
  } catch (err) {
    await rollback();
    throw err;
  }

  const folderHash = (await computeFolderHash(finalDir).catch(() => null)) ?? '';

  if (claudeRealDirBackup) {
    try {
      await ensureSymlinkToShared(claudeLink, finalDir);
    } catch (err) {
      await rollback();
      throw err;
    }
  }
  if (codexRealDirBackup) {
    try {
      await ensureSymlinkToShared(codexLink, finalDir);
    } catch (err) {
      await rollback();
      throw err;
    }
  }

  const nowSec = Math.floor(Date.now() / 1000);
  try {
    await registryService.addInstall(skillName, finalDir, {
      version: '0.1.0',
      authorId: getCurrentUserId() ?? '',
      folderHash,
      installedAt: nowSec,
      updatedAt: nowSec,
      origin: 'learned',
      provenance,
    });
  } catch (err) {
    log.error('registry.addInstall failed, rolling back files:', err);
    await rollback();
    throw err;
  }

  let replacedBackupPath: string | undefined;
  if (claudeRealDirBackup) {
    replacedBackupPath = claudeRealDirBackup;
  } else if (codexRealDirBackup) {
    replacedBackupPath = codexRealDirBackup;
  }
  if (replaceDir) {
    const dest = path.join(learnBackupsRoot(), `${skillName}-${Date.now()}`);
    try {
      await fs.promises.mkdir(learnBackupsRoot(), { recursive: true });
      await moveDir(replaceDir, dest);
      if (!replacedBackupPath) replacedBackupPath = dest;
    } catch (err) {
      log.warn(`persist backup failed, replaced dir left at ${maskPath(replaceDir)}:`, err);
    }
  }

  if (!claudeRealDirBackup && await shouldProjectToClaudeSkills()) {
    try {
      await ensureSymlinkToShared(claudeLink, finalDir);
    } catch (err) {
      log.warn('claude symlink failed (non-fatal):', err);
    }
  }
  try {
    const ownerId = getCurrentDataOwnerId();
    const linkResult = await withSharedGlobalSkillProjectionMutation(ownerId, () =>
      prepareSharedGlobalSkillLinks({
        assertOwnerStable: () =>
          assertGhostSkillProjectionBoundaryStableForOwner(ownerId),
      }),
    );
    for (const warning of linkResult.warnings) {
      log.warn('shared global skill link warning:', warning);
    }
  } catch (err) {
    log.warn('prepare shared global skill links failed:', err);
  }

  return { name: skillName, absolutePath: finalDir, ...(replacedBackupPath ? { replacedBackupPath } : {}) };
}

export function resolveInstalledSkillDir(skillName: string): string {
  return path.join(globalSkillsDir(), skillName);
}
