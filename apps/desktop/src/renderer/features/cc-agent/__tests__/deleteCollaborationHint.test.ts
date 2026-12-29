import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { isOrcaLeadSession } from '@/lib/orcaSessionIdentity';
import { callbacksFromSessionModule, loadSidebarCallback } from './loadSidebarCallback';

const loadHeaderCallback = callbacksFromSessionModule('SessionContentHeader.tsx');
const loadDetailCallback = callbacksFromSessionModule('../right-sidebar/plugins/bot-glance/BotTaskDetailPane.tsx');

const HINT = 'ccAgent.sidebar.confirmDelete.collaborationHint';
const DESCRIPTION = 'ccAgent.sidebar.confirmDelete.description';
const BULK_DESCRIPTION = 'ccAgent.sidebar.bulkSelection.confirmDelete.description';
const WORKTREE = 'ccAgent.sidebar.confirmDelete.dirtyWorktreeWarning';
const t = (key: string) => key;

type Row = { id: string; status: string; orcaRole?: 'lead' | 'worker' | null; deviceLinkDeviceId?: string };
const row = (orcaRole?: Row['orcaRole'], extra: Partial<Row> = {}): Row => ({
  id: 'task', status: 'active', ...(orcaRole === undefined ? {} : { orcaRole }), ...extra,
});

const roles = [
  ['a local lead', row('lead'), true],
  ['a lead on another device', row('lead', { deviceLinkDeviceId: 'device-1' }), true],
  ['an archived lead', row('lead', { status: 'archived' }), true],
  ['a worker', row('worker'), false],
  ['an ordinary task', row(null), false],
  ['a task without role data', row(), false],
] as const;

const expected = (base: string, hinted: boolean, warning = '') =>
  [base, hinted ? HINT : '', warning].filter(Boolean).join(' ');

function sidebarDescription(session: Row | undefined, override?: Row, worktreeWarningKey: string | null = null) {
  return loadSidebarCallback('deleteConfirmDescription', {
    t, isOrcaLeadSession,
    confirm: { open: true, sessionId: 'task', action: 'delete', worktreeWarningKey, ...(override ? { session: override } : {}) },
    sessionsById: new Map(session ? [['task', session]] : []),
  });
}

describe('delete confirmation collaboration hint', () => {
  it.each(roles)('sidebar delete of %s', (_name, session, hinted) => {
    expect(sidebarDescription(session)).toBe(expected(DESCRIPTION, hinted));
    expect(sidebarDescription(session, undefined, WORKTREE)).toBe(expected(DESCRIPTION, hinted, WORKTREE));
  });

  it('sidebar delete follows the confirmed row and stays silent when the row is unknown', () => {
    expect(sidebarDescription(row(null), row('lead'))).toBe(expected(DESCRIPTION, true));
    expect(sidebarDescription(row('lead'), row(null))).toBe(DESCRIPTION);
    expect(sidebarDescription(undefined)).toBe(DESCRIPTION);
  });

  it.each(roles)('header delete of %s', async (_name, session, hinted) => {
    const confirmDialog = vi.fn(async (_options: Record<string, unknown>) => false);
    const runSessionAction = vi.fn();
    await loadHeaderCallback('handleDelete', {
      t, isOrcaLeadSession, confirmDialog, runSessionAction, session, remoteWritesBlocked: false,
      captureFailedPreviewDiscard: () => undefined, readOnly: false, sharedGuest: false,
      resolveWorktreeRemovalPreflight: async () => 'dirty', deleteWorktreeWarningKey: () => WORKTREE,
    })();
    expect(confirmDialog).toHaveBeenCalledExactlyOnceWith({
      title: 'ccAgent.sidebar.confirmDelete.title',
      description: expected(DESCRIPTION, hinted, WORKTREE),
      confirmText: 'ccAgent.sidebar.confirmDelete.confirm',
      cancelText: 'ccAgent.sidebar.confirmDelete.cancel',
      confirmVariant: 'destructive',
    });
    expect(runSessionAction).not.toHaveBeenCalled();
  });

  it.each(roles)('teammate task detail delete of %s still deletes once confirmed', async (_name, session, hinted) => {
    const confirm = vi.fn(async (_options: { description: string }) => true);
    const runSessionAction = vi.fn(async () => true);
    const returnIfCurrentTask = vi.fn();
    await loadDetailCallback('handleDelete', {
      t, isOrcaLeadSession, confirm, runSessionAction, returnIfCurrentTask,
      taskItem: { session }, remoteWritesBlocked: false,
    })();
    expect(confirm.mock.calls[0]![0].description).toBe(expected(DESCRIPTION, hinted));
    expect(runSessionAction).toHaveBeenCalledExactlyOnceWith('task', 'delete', { activeSessionId: undefined });
    expect(returnIfCurrentTask).toHaveBeenCalledOnce();
  });

  it.each([
    ['only ordinary tasks', [row(null), row('worker', { id: 'worker' })], false],
    ['one lead among ordinary tasks', [row(null), row('lead', { id: 'lead' })], true],
    ['several leads', [row('lead'), row('lead', { id: 'lead-2', deviceLinkDeviceId: 'device-1' })], true],
    ['a lead that is already deleted', [row(null), row('lead', { id: 'gone', status: 'deleted' })], false],
  ] as const)('bulk delete with %s', async (_name, selectedSessions, hinted) => {
    const confirmDialog = vi.fn(async (_options: { description: string }) => false);
    const setBulkActionPending = vi.fn();
    await loadSidebarCallback('handleBulkDelete', {
      t, confirmDialog, selectedSessions, setBulkActionPending,
      bulkActionPending: null, isRemoteSessionWriteBlocked: () => false,
      summarizeWorktreesForRemoval: async () => ({ dirtyCount: 0, gitOperationCount: 0, unverifiedCount: 0 }),
    })();
    expect(confirmDialog.mock.calls[0]![0].description).toBe(expected(BULK_DESCRIPTION, hinted));
    expect(setBulkActionPending).not.toHaveBeenCalled();
  });

  it('is translated in every locale', () => {
    const root = resolve('src/renderer/i18n/locales');
    const hints = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).map(({ name }) =>
      JSON.parse(readFileSync(resolve(root, name, 'common.json'), 'utf8')).ccAgent.sidebar.confirmDelete.collaborationHint);
    expect(hints).toHaveLength(13);
    expect(hints.every(hint => typeof hint === 'string' && hint.trim() !== '' && !hint.includes('{{'))).toBe(true);
    expect(new Set(hints).size).toBe(13);
  });
});
