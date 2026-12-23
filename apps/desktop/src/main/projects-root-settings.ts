import { activeOwnerScopeKey, ownerScopedUserDataPath } from './appSessionState.js';
import { createLogger } from './logger.js';
import { createProjectsRootStore, PROJECTS_ROOT_SETTINGS_FILE, writeProjectsRoot } from './ownerDirectorySettingsCore.js';

const store = createProjectsRootStore({
  filePath: () => ownerScopedUserDataPath(PROJECTS_ROOT_SETTINGS_FILE),
  scopeKey: () => activeOwnerScopeKey(),
  log: createLogger('projects-root-settings'),
});

export function readProjectsRootDirectory(): string | null {
  store.invalidateIfChanged();
  return store.read().directory;
}

export async function writeProjectsRootDirectory(directory: string | null): Promise<void> {
  await writeProjectsRoot(store, directory);
}
