import { ownerDatabasePath } from '../profile-path.mjs';
import type { DatabaseSizeWarningDeps } from '../ipc-bindings/database-size-warning.js';

export function assembleDatabaseSizeWarning(
  profileDir: string,
  runtime: { readonly owner: string | null },
  onSettingsChanged: () => void,
): DatabaseSizeWarningDeps {
  return {
    getUserDataDir: () => profileDir,
    getCurrentDbPath: () => (runtime.owner ? ownerDatabasePath(profileDir, runtime.owner) : null),
    getCurrentUserId: () => runtime.owner ?? null,
    resolveDbPathForUser: userId => ownerDatabasePath(profileDir, userId),
    onSettingsChanged,
  };
}
