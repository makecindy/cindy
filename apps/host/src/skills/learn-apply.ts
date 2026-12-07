import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ApplyProposalParams, ApplyProposalResult } from '../../../desktop/src/main/learn-host/apply.js';
import type { LearnApplyContext } from '../../../desktop/src/main/learn-host/controllerCore.js';
import { collectLearnProposalFiles } from '../../../desktop/src/main/learn-host/stagingCore.js';
import { computeProposalFingerprint, type ProposalFile } from '../../../desktop/src/main/learn-host/stagingValidation.pure.js';
import { isValidImportSkillName } from '../../../desktop/src/main/skillhub/importLocalSkill.pure.js';
import { inspectLearnTargetIdentity } from '../../../desktop/src/main/skillhub/learnLegacyInstall.js';
import { installIdentity, stageIo } from '../../../desktop/src/main/skillhub/installStage.js';
import { runInstallTransaction } from '../../../desktop/src/main/skillhub/installTransaction.js';
import { readBoundedFileNoFollowWithStat } from '../../../desktop/src/main/utils/readBoundedFile.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { captureHostLearnStorage } from '../agent/learn-storage.js';

type Storage = NonNullable<ReturnType<typeof captureHostLearnStorage>>;
type Collected = { files: ProposalFile[]; violations: string[] };

function verifyProposal({ files, violations }: Collected, reviewedFingerprint: string) {
  if (violations.length || computeProposalFingerprint(files) !== reviewedFingerprint) {
    throwIpcError('LEARN_INVALID_STATE', 'The reviewed Learn proposal changed before installation');
  }
  return files;
}

export function createHostLearnApply(scope: Storage, authorId: string) {
  return async function applyProposal(
    { proposalDir, skillName, provenance }: ApplyProposalParams,
    { lease, reviewedProposalFingerprint, recheckTarget, assertAuthorized, onCommit }: LearnApplyContext,
  ): Promise<ApplyProposalResult> {
    if (!isValidImportSkillName(skillName)) throwIpcError('INVALID_PARAMS', 'Invalid Learn skill name');
    const home = fs.realpathSync.native(os.homedir());
    const agents = path.join(home, '.agents');
    const parent = path.join(agents, 'skills');
    const target = path.join(parent, skillName);
    let committed = false;
    const settle = () => {
      scope.assertWrite();
      installIdentity(agents, true);
      installIdentity(parent, true);
    };
    const check = () => {
      if (!committed) assertAuthorized?.();
      settle();
    };
    check();
    const original = inspectLearnTargetIdentity(target, skillName);
    const verifySource = () => {
      scope.verifyStagingPath(proposalDir);
      const identity = installIdentity(proposalDir, true);
      if (!identity) throwIpcError('LEARN_INVALID_STATE', 'Learn proposal directory is missing');
      return identity;
    };
    const source = verifySource();
    const materialize = async (stage: string, checkStage: () => void) => {
      const files = verifyProposal(await scope.staging.collectProposalFiles(proposalDir), reviewedProposalFingerprint);
      const checkCopy = () => {
        checkStage();
        if (verifySource() !== source) throwIpcError('LEARN_INVALID_STATE', 'Learn proposal directory changed');
      };
      const io = stageIo(checkCopy);
      for (const file of files) {
        const from = path.join(proposalDir, file.relPath);
        const into = path.join(stage, file.relPath);
        checkCopy();
        const copy = await readBoundedFileNoFollowWithStat(from, file.size, {
          containWithin: proposalDir, nonBlocking: true, rejectHardLinks: true,
        });
        if (copy?.bytes.length !== file.size) throwIpcError('LEARN_INVALID_STATE', 'A reviewed Learn file changed');
        await io.mkdir(path.dirname(into));
        await io.write(into, copy.bytes, (copy.stat.mode & 0o100n) !== 0n);
      }
      checkStage();
      const copied = await collectLearnProposalFiles(stage);
      checkStage();
      verifyProposal(copied, reviewedProposalFingerprint);
    };
    const installedAt = Math.floor(Date.now() / 1000);
    const result = (backup?: string): ApplyProposalResult => ({
      name: skillName, absolutePath: target, ...(backup ? { replacedBackupPath: backup } : {}),
    });
    const backup = await runInstallTransaction({
      ownerId: scope.ownerId,
      original,
      check,
      settle,
      ensureParent: () => {
        check();
        fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
      },
      beforeSwitch() {
        if (verifySource() !== source) throwIpcError('LEARN_INVALID_STATE', 'Learn proposal directory changed');
      },
      beforeRegistryPrepare: async () => {
        await recheckTarget();
        check();
      },
      registryAlternates: [path.join(os.homedir(), '.agents', 'skills', skillName)],
    }, lease, target, materialize, folderHash => ({
      version: '0.1.0', origin: 'learned', authorId, folderHash, installedAt, updatedAt: installedAt, provenance,
    }), {
      name: skillName, preserveLearnLegacy: true,
      onCommit: backupPath => {
        committed = true;
        onCommit?.(result(backupPath));
      },
    });
    return result(backup);
  };
}
