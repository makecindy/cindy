import path from 'node:path';

import { isManagedDialogueWorkspacePath } from './localDb/dialogueWorkdirSelfHeal.js';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from './appSessionState.js';
import { createLogger } from './logger.js';
import { createWorkspaceDirectoryStore, DIALOGUE_WORKSPACE_SETTINGS_FILE, writeWorkspaceDirectory } from './ownerDirectorySettingsCore.js';
import type { DialogueWorkspaceSettingsState } from '../shared/dialogueWorkspaceSettings.js';

const store = createWorkspaceDirectoryStore({
  filePath: () => ownerScopedUserDataPath(DIALOGUE_WORKSPACE_SETTINGS_FILE),
  scopeKey: () => activeOwnerScopeKey(),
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

export async function writeDialogueWorkspaceDirectory(directory: string | null): Promise<void> {
  await writeWorkspaceDirectory(store, 'dialogue', directory);
}

export function isDialogueWorkdir(scopeKey: string): boolean {
  if (!path.isAbsolute(scopeKey)) return false;
  const target = path.normalize(scopeKey);
  const recoveryRoot = ownerScopedUserDataPath('dialogues', 'worktree-recovery');
  const [recoveryKey] = path.relative(recoveryRoot, target).split(path.sep);
  if (/^[a-f0-9]{64}$/.test(recoveryKey)) return true;
  return dialogueWorkspaceRoots().some((root) => {
    const rel = path.relative(path.normalize(root), target);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
    const [parent, session] = rel.split(path.sep);
    return !!session && isManagedDialogueWorkspacePath(path.join(root, parent, session), root);
  });
}
