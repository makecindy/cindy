import path from 'node:path';
import { IM_SESSION_SOURCES } from '@cindy/maker-shared/session-list';
import { getManagedWorktreeBasePath } from '../../shared/managedWorktreePaths.js';
import { availableProjectRoots, isPathWithin } from './paths.js';

export type HookInboxLocation = {
  workingDir?: string | null;
  projectDir?: string | null;
  requireExactWorkspaceRoot?: boolean;
};

type BindingCheck = (sessionId: string, location: HookInboxLocation) => boolean;
let checkBinding: BindingCheck | undefined;
let persistedBinding: BindingCheck | undefined;

export function registerPersistedInboxBinding(check: BindingCheck) {
  persistedBinding = check;
  return () => {
    if (persistedBinding === check) persistedBinding = undefined;
  };
}

export function inboxLocationAllowed(
  { workingDir, projectDir, requireExactWorkspaceRoot }: HookInboxLocation,
  roots: readonly string[],
  dialogueRoots: readonly string[],
  removedRoots: readonly string[] = [],
): boolean {
  if (!workingDir || !path.isAbsolute(workingDir)) return false;
  const inDialogue = (dir: string) => dialogueRoots.some(root => isPathWithin(root, dir));
  if (requireExactWorkspaceRoot) {
    return !inDialogue(workingDir) && roots.some(root => isPathWithin(root, workingDir) && isPathWithin(workingDir, root));
  }
  if (inDialogue(workingDir)) {
    if (!projectDir || inDialogue(projectDir)) return true;
    return roots.some(root => isPathWithin(root, projectDir) && isPathWithin(projectDir, root));
  }
  const base = getManagedWorktreeBasePath(workingDir.replaceAll('\\', '/'));
  return availableProjectRoots(roots, removedRoots, workingDir).some(root => !base || isPathWithin(base, root));
}

export function hasInboxBinding(sessionId: string, location: HookInboxLocation): boolean {
  return (persistedBinding ?? checkBinding)?.(sessionId, location) === true;
}

export function registerInboxHookBinding(check: BindingCheck) {
  checkBinding = check;
  return () => {
    if (checkBinding === check) checkBinding = undefined;
  };
}

export function hasActiveHookBinding(sessionId: string, location: HookInboxLocation): boolean {
  return checkBinding?.(sessionId, location) === true;
}

export const imRouteColumns = (columns: typeof import('../localDb/schema.js').sessions) => ({
  imChannel: columns.imChannel,
  imBotContextId: columns.imBotContextId,
  imUserId: columns.imUserId,
  feishuBotAppId: columns.feishuBotAppId,
  feishuOpenId: columns.feishuOpenId,
});

export function isInboxImSource(row: { source: string; imChannel?: string | null }): boolean {
  return row.source === 'desktop' ? Boolean(row.imChannel) : IM_SESSION_SOURCES.has(row.source);
}

export function isBoundInboxSession(row: HookInboxLocation & {
  id: string;
  status: string;
  source: string;
  imChannel?: string | null;
  imBotContextId?: string | null;
  imUserId?: string | null;
  feishuBotAppId?: string | null;
  feishuOpenId?: string | null;
}) {
  if (row.status !== 'active' || !isInboxImSource(row)) return false;
  if (row.source === 'desktop') return hasInboxBinding(row.id, row);
  return Boolean(
    (row.imBotContextId && row.imUserId) ||
    (row.source === 'feishu' && row.feishuBotAppId && row.feishuOpenId) ||
    hasInboxBinding(row.id, row)
  );
}
