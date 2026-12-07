import { activeOwnerScopeKey, ownerScopedUserDataPath } from './appSessionState.js';
import { createLogger } from './logger.js';
import { createWorkspaceDirectoryStore, DIALOGUE_WORKSPACE_SETTINGS_FILE, writeWorkspaceDirectory } from './ownerDirectorySettingsCore.js';
import type { DialogueWorkspaceSettingsState } from '../shared/dialogueWorkspaceSettings.js';

const store = createWorkspaceDirectoryStore({
  filePath: () => ownerScopedUserDataPath(DIALOGUE_WORKSPACE_SETTINGS_FILE),
  scopeKey: activeOwnerScopeKey,
  log: createLogger('dialogue-workspace'),
}, 'dialogue');

export function readDialogueWorkspaceSettings(): DialogueWorkspaceSettingsState {
  store.invalidateIfChanged();
  const { directory } = store.read();
  return { directory: directory ?? ownerScopedUserDataPath('dialogues'), isCustomized: directory !== null };
}

export function dialogueWorkspaceRoots(): string[] {
  store.invalidateIfChanged();
  const { directory, previousDirectories } = store.read();
  return [...new Set([ownerScopedUserDataPath('dialogues'), ...previousDirectories, ...(directory ? [directory] : [])])];
}

/** Only Main's native folder picker calls this; no arbitrary Renderer path input. */
export async function writeDialogueWorkspaceDirectory(directory: string | null): Promise<void> {
  await writeWorkspaceDirectory(store, 'dialogue', directory);
}
