/**
 * Host adapter for automatic Git snapshots.
 *
 * The shared implementation lives in gitSnapshotHostCore.ts (used by both
 * Desktop and the Node Host); this module preserves the export Desktop callers use.
 */

export {
  createGitSnapshotCoordinator,
  type GitSnapshotCoordinatorHostDeps,
  type MakerForGitSnapshot,
} from './gitSnapshotHostCore.js';
