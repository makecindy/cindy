import type { MigrationHandoff } from './handoff.js';
import { packingMayRecover, targetFinishedTrying } from './moveRetryCore.js';
import { migrationErrorCode } from './windowCore.js';

export type MoveLoad = Pick<
  MigrationHandoff,
  'wholeFolder' | 'noHistory' | 'files' | 'leaveChanging' | 'textOnly' | 'noImages'
>;

const TARGET_PROJECT_FAILURES = new Set([
  'MIGRATION_REPOSITORY_UNAVAILABLE',
  'MIGRATION_WORKTREE_FAILED',
  'MIGRATION_INVALID_BUNDLE',
  'MIGRATION_TARGET_NOT_EMPTY',
]);
const ANSWERED_PROJECT_FAILURES = new Set(['MIGRATION_WORKSPACE_CHANGED', 'MIGRATION_FAILED']);

function fewerFiles(load: MoveLoad, changesOnly: boolean): MoveLoad | null {
  if (load.files === 'none') return null;
  return { files: load.files === 'essential' || changesOnly ? 'none' : 'essential' };
}

function shorterConversation(load: MoveLoad): MoveLoad | null {
  if (!load.textOnly) return { textOnly: true };
  return load.noImages ? null : { noImages: true };
}

export function lighterMove(
  load: MoveLoad,
  error: unknown,
  packed: { changesOnly?: true; partial?: true },
): MoveLoad | null {
  const code = migrationErrorCode(error);
  const answered = targetFinishedTrying(error);
  if (!packed.partial)
    return code === 'MIGRATION_REPOSITORY_UNAVAILABLE' && !load.wholeFolder ? { wholeFolder: true } : null;
  if (code === 'MIGRATION_NO_SPACE') return fewerFiles(load, packed.changesOnly === true);
  if (code === 'MIGRATION_NO_MEMORY' && answered)
    return shorterConversation(load) ?? fewerFiles(load, packed.changesOnly === true);
  if (code === 'MIGRATION_INCOMPLETE_CONTEXT') return load.textOnly ? null : { textOnly: true };
  if (!TARGET_PROJECT_FAILURES.has(code) && !(answered && ANSWERED_PROJECT_FAILURES.has(code)))
    return !answered && packingMayRecover(error) && !load.leaveChanging ? { leaveChanging: true } : null;
  if (packed.changesOnly && !load.wholeFolder) return { wholeFolder: true };
  if (load.files === 'none') return null;
  return load.noHistory ? { files: 'none' } : { noHistory: true };
}
