import fs from 'node:fs';
import { ownerScopedUserDataPath } from '../appSessionState';
import { createLogger, maskPath } from '../logger';
import { createLearnStaging } from './stagingCore';

export { REFERENCE_DIR_NAME, type ScanStagingResult } from './stagingCore';

const log = createLogger('learn-host:staging');

export const {
  stagingRoot,
  stagingDirForRun,
  createStagingDir,
  cleanupStaging,
  scanStaging,
  stripUnreviewedEntries,
  writeReferenceFiles,
  renameProposalDir,
  freezeProposal,
  collectProposalFiles,
  unfreezeProposal,
  computeTargetDirFingerprint,
  sweepOrphans,
} = createLearnStaging({
  root: () => ownerScopedUserDataPath('learn', 'staging'),
  dirForRun: runId => ownerScopedUserDataPath('learn', 'staging', runId),
  mutations: {
    mkdir: (...args) => fs.promises.mkdir(...args),
    rm: (...args) => fs.promises.rm(...args),
    rename: (...args) => fs.promises.rename(...args),
    writeFile: (...args) => fs.promises.writeFile(...args),
  },
  log: { warn: (...args) => log.warn(...args), info: (...args) => log.info(...args) },
  maskPath: value => maskPath(value),
});
