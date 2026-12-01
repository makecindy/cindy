/**
 * Desktop assembly for worktree restore recovery ports (`restoreRecoveryPorts.ts`).
 *
 * Each port forwards at call time (architecture-invariants §5) so Desktop tests
 * mocking `recoveryArchive` or `legacyRuntimeGuard` remain effective.
 */

import { withLegacyWorktreeRuntimeGuard } from './legacyRuntimeGuard.js';
import {
  extractRecoveryArchive,
  inventoryWorktree,
  verifyRecoveryArchive,
} from './recoveryArchive.js';
import { configureRestoreRecoveryPorts } from './restoreRecoveryPorts.js';

configureRestoreRecoveryPorts({
  supportsEncryptedArchive: true,
  withLegacyWorktreeRuntimeGuard: (task) => withLegacyWorktreeRuntimeGuard(task),
  inventoryWorktree: (...args) => inventoryWorktree(...args),
  verifyRecoveryArchive: (...args) => verifyRecoveryArchive(...args),
  extractRecoveryArchive: (...args) => extractRecoveryArchive(...args),
});
