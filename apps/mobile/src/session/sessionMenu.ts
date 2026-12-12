import { isSharedTaskPeer } from '@cindy/device-link';
import { isDefaultDraftSessionTitle } from '@cindy/maker-shared/session-title';

import { i18n } from '@/i18n';
import { sessionCollaborationLabel } from '@/session/collaboration';
import { normalizeExtraDirs } from '@/session/newSession';
import { buildMobileSessionDeepLink } from '@/session/sessionLinks';
import { sessionWorktreeInfo } from '@/session/sessionWorktree';
import type { RemoteSession } from '@/session/types';
import { formatRemoteMoney, resolveSessionTotalMoney } from '@/session/remoteMoney';

export type SessionMenuView = 'menu' | 'info' | 'rename' | 'questions';

export function sessionMenuAllowsRename(
  session: Pick<RemoteSession, 'deviceLinkDeviceId' | 'orcaRole'>,
  messageOnly: boolean,
): boolean {
  return !messageOnly && session.orcaRole !== 'worker' && !isSharedTaskPeer(session.deviceLinkDeviceId ?? '');
}

export interface SessionMenuChip {
  id: 'pinned' | 'archived' | 'collab';
  label: string;
}

export interface SessionMenuHeaderModel {
  title: string;
  chips: SessionMenuChip[];
  metaLine: string;
  usageSummary: string | null;
}

export type SessionMenuActionId = 'rename' | 'copyLink' | 'pin' | 'archive' | 'delete';

export interface SessionMenuAction {
  id: SessionMenuActionId;
  label: string;
  tone: 'default' | 'danger';
  disabled: boolean;
  testID: string;
}

export function buildSessionMenuHeader(
  session: RemoteSession,
  pluginEngineName?: string | null,
): SessionMenuHeaderModel {
  const chips: SessionMenuChip[] = [];
  if (session.pinnedAt) chips.push({ id: 'pinned', label: i18n.t('session.menu.chipPinned') });
  if (session.status === 'archived') chips.push({ id: 'archived', label: i18n.t('session.menu.chipArchived') });
  const collabLabel = sessionCollaborationLabel(session);
  if (collabLabel) chips.push({ id: 'collab', label: collabLabel });

  return {
    title: isDefaultDraftSessionTitle(session.title)
      ? i18n.t('session.menu.unnamedTitle')
      : session.title || workspaceName(session) || i18n.t('session.menu.titleFallback'),
    chips,
    metaLine: buildSessionMenuMetaLine(session, pluginEngineName),
    usageSummary: buildSessionMenuUsageSummary(session),
  };
}

export function buildSessionMenuActions(input: {
  archived: boolean;
  pinned: boolean;
  busy: boolean;
  writeDisabled: boolean;
}): SessionMenuAction[] {
  return [
    {
      id: 'rename',
      label: i18n.t('session.menu.renameAction'),
      tone: 'default',
      disabled: input.writeDisabled,
      testID: 'session.renameAction',
    },
    {
      id: 'copyLink',
      label: i18n.t('session.menu.copyLinkAction'),
      tone: 'default',
      disabled: input.busy,
      testID: 'session.copyLinkAction',
    },
    {
      id: 'pin',
      label: input.pinned ? i18n.t('session.menu.unpin') : i18n.t('session.menu.pin'),
      tone: 'default',
      disabled: input.writeDisabled,
      testID: 'session.pinButton',
    },
    {
      id: 'archive',
      label: input.archived ? i18n.t('session.menu.restore') : i18n.t('session.menu.archive'),
      tone: 'default',
      disabled: input.writeDisabled,
      testID: input.archived ? 'session.restoreButton' : 'session.archiveButton',
    },
    {
      id: 'delete',
      label: i18n.t('session.menu.deleteAction'),
      tone: 'danger',
      disabled: input.writeDisabled,
      testID: 'session.deleteButton',
    },
  ];
}

export interface SessionInfoWorkspaceModel {
  label: string;
  name: string;
  path: string;
}

export function buildSessionInfoWorkspace(
  session: Pick<RemoteSession, 'workingDir' | 'worktreePath'>,
): SessionInfoWorkspaceModel | null {
  const worktree = sessionWorktreeInfo(session);
  if (worktree) return { label: 'Worktree', name: worktree.name, path: worktree.path };
  const workingDir = session.workingDir?.trim();
  if (!workingDir) return null;
  return { label: i18n.t('session.menu.workingDir'), name: lastPathPart(workingDir), path: workingDir };
}

export function sessionInfoShowsExtraDirs(
  session: Pick<RemoteSession, 'agentKind' | 'workspaceKind' | 'workingDir'>,
): boolean {
  return (session.agentKind === 'cc' || session.agentKind === 'acp')
    && session.workspaceKind === 'project'
    && !!session.workingDir;
}

export function addSessionExtraDir(
  current: readonly string[] | null | undefined,
  path: string,
): { dirs: string[]; changed: boolean } {
  const base = normalizeExtraDirs(current ?? undefined);
  const dirs = normalizeExtraDirs([...base, path]);
  return { dirs, changed: dirs.length !== base.length };
}

export function removeSessionExtraDir(
  current: readonly string[] | null | undefined,
  path: string,
): string[] {
  return normalizeExtraDirs(current ?? undefined).filter((dir) => dir !== path);
}

export function sessionMenuCopyLink(
  session: Pick<RemoteSession, 'id' | 'canonicalDeviceId' | 'deviceLinkDeviceId'>,
): string {
  return buildMobileSessionDeepLink(session.id, { session });
}

export function settleSessionMenuBack(view: SessionMenuView): { close: boolean } {
  return { close: view === 'menu' };
}

const AI_RENAME_OFFLINE_ERROR_CODES = [
  'DEVICE_OFFLINE',
  'LINK_NOT_OPEN',
  'NOT_CONNECTED',
  'BACKPRESSURE',
  'INVOKE_TIMEOUT',
] as const;

const AI_RENAME_BUSINESS_ERROR_KEYS = {
  TITLE_NO_MATERIAL: 'session.menu.aiRenameNoMaterial',
  TITLE_PROVIDER_UNSUPPORTED: 'session.menu.aiRenameProviderUnsupported',
} as const;

export function aiRenameFailureKey(error: unknown): string {
  const directCode = error instanceof Error ? readErrorCode(error) : '';
  const text = error instanceof Error ? `${directCode} ${error.message}` : String(error);
  for (const [code, key] of Object.entries(AI_RENAME_BUSINESS_ERROR_KEYS)) {
    if (text.includes(`[${code}]`) || directCode === code) {
      return key;
    }
  }
  if (text.includes('CHANNEL_NOT_ALLOWED') || text.includes('VERSION_MISMATCH')) {
    return 'session.menu.aiRenameUnsupported';
  }
  if (AI_RENAME_OFFLINE_ERROR_CODES.some((code) => text.includes(code))) {
    return 'session.menu.aiRenameOffline';
  }
  return 'session.menu.aiRenameFailed';
}

export function aiRenameFailureText(error: unknown): string {
  return i18n.t(aiRenameFailureKey(error));
}

function readErrorCode(error: Error): string {
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' ? code : '';
}

function buildSessionMenuMetaLine(
  session: RemoteSession,
  pluginEngineName?: string | null,
): string {
  const agentLabel = session.agentKind === 'codex'
    ? 'Codex'
    : session.agentKind === 'pi'
      ? 'Pi'
      : session.agentKind === 'acp'
        ? (pluginEngineName?.trim() || i18n.t('models.pluginEngines.genericName'))
        : 'Claude';
  const parts = [agentLabel];
  const worktree = sessionWorktreeInfo(session);
  const workspace = workspaceName(session);
  if (worktree) {
    parts.push(`worktree ${worktree.name}`);
  } else if (workspace) {
    parts.push(workspace);
  }
  return parts.join(' · ');
}

function buildSessionMenuUsageSummary(session: RemoteSession): string | null {
  const parts: string[] = [];
  const displayMoney = resolveSessionTotalMoney(session);
  if (displayMoney) parts.push(formatRemoteMoney(displayMoney));
  const contextTokens = readPositiveNumber(session.contextTokens);
  const contextWindow = readPositiveNumber(session.contextWindow);
  if (contextTokens !== null && contextWindow !== null) {
    const percent = Math.min(100, Math.max(0, (contextTokens / contextWindow) * 100));
    parts.push(i18n.t('session.menu.contextUsageSummary', { percent: Math.round(percent) }));
  }
  return parts.length > 0 ? parts.join(' · ') : null;
}

function workspaceName(session: Pick<RemoteSession, 'workingDir'>): string | null {
  const workingDir = session.workingDir?.trim();
  return workingDir ? lastPathPart(workingDir) : null;
}

function lastPathPart(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] ?? path;
}

function readPositiveNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}
