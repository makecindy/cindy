// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { Session } from '@/lib/ccAgent.types';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkdirBrowseRoute } from '../WorkdirBrowseRoute';
import { discardDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import { resetDirtyWorktreePreflightCache } from '@/lib/worktreeRemovalWarning';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getLastCreatedTaskWorkspace } from '@/state/lastCreatedTaskWorkspace';
import { loadActiveBoundSchedules } from '@/features/scheduler/lib/archiveScheduleWarning';

const state = vi.hoisted(() => ({
  onClose: null as null | ((id: string, neighbor: string | null) => Promise<void>),
  confirmSwitchAway: vi.fn(async () => true),
  onCreateNew: null as null | ((agentKind: 'cc') => Promise<void>),
  tabSessions: [] as Session[],
  createSession: vi.fn(),
  confirm: vi.fn(), confirmWithCheckboxes: vi.fn(), worktreeRemovalPreview: vi.fn(),
  setStatus: vi.fn(), navigate: vi.fn(), cleanupAttachments: vi.fn(),
  refreshInBackground: vi.fn(),
  sessions: [{ id: 'file-task', title: 'file-task', status: 'active', workingDir: '/synthetic-project', workspaceKind: 'project' }] as Session[],
  empty: [] as never[],
  autosaveReady: true,
  editorAutosaveReady: undefined as boolean | undefined,
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => state.navigate,
  useParams: () => ({ sessionId: 'file-task' }),
  useSearchParams: () => [new URLSearchParams(), vi.fn()],
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/hooks/useCCSessions', () => ({ useCCSessions: () => ({ sessions: state.sessions, patchLocal: vi.fn(), refreshSessions: vi.fn(), createSession: state.createSession }) }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { refreshInBackground: state.refreshInBackground } }));
vi.mock('@/lib/sessionService', () => ({ setStatus: state.setStatus }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { getRunningSnapshot: () => new Map(), closeSessionQuery: vi.fn(), purgeSession: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: state.confirm, confirmWithCheckbox: vi.fn(), confirmWithCheckboxes: state.confirmWithCheckboxes, confirmThree: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn() } }));
vi.mock('@/features/scheduler/lib/archiveScheduleWarning', async (importOriginal) => ({
  ...await importOriginal<typeof import('@/features/scheduler/lib/archiveScheduleWarning')>(),
  loadActiveBoundScheduleNames: vi.fn(async () => new Map()),
  loadActiveBoundSchedules: vi.fn(async () => new Map()),
}));
vi.mock('@/hooks/useAgentIslandSettings', () => ({ isAgentIslandSupported: () => false }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ getSessionDeviceId: () => null, remoteProjectsStore: { subscribe: () => () => {}, getVisibleMergedRemoteSessions: () => state.empty } }));
vi.mock('@/features/cc-agent/CCAgentSessionView', () => ({ CCAgentSessionView: () => null }));
vi.mock('@/features/cc-agent/CindyMakeSessionGate', () => ({ CindyMakeSessionGate: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/features/cc-agent/OrcaSplitView', () => ({ OrcaSplitView: () => null }));
vi.mock('@/components/interaction-portal', () => ({ InteractionPromptSlot: () => null }));
vi.mock('../hooks/useFileContent', () => ({ useFileContent: () => ({ content: null, autosaveReady: state.autosaveReady, setLocal: vi.fn() }) }));
vi.mock('../hooks/useChatRailResize', () => ({ useChatRailResize: () => ({ width: 400 }) }));
vi.mock('../hooks/useChatRailCollapsed', () => ({ useChatRailCollapsed: () => ({ collapsed: false }) }));
vi.mock('../hooks/useConfirmSwitchAwayIfDirty', () => ({ useConfirmSwitchAwayIfDirty: () => state.confirmSwitchAway }));
vi.mock('../FileBodyView', () => ({ FileBodyView: ({ autosaveReady }: { autosaveReady?: boolean }) => {
  state.editorAutosaveReady = autosaveReady; return null;
} }));
vi.mock('../FileTabsBar', () => ({ FileTabsBar: () => null }));
vi.mock('../SessionTabsBar', () => ({ SessionTabsBar: ({ sessions, onClose, onCreateNew }: {
  sessions: Session[]; onClose: typeof state.onClose; onCreateNew: typeof state.onCreateNew;
}) => { state.tabSessions = sessions; state.onClose = onClose; state.onCreateNew = onCreateNew; return null; } }));
const draft = { text: plainTextToTiptapDoc('unsent file-view text'), attachments: [{
  id: 'attachment', name: 'notes.txt', path: 'synthetic-9794-files.bin', ext: 'txt', size: 5,
  category: 'text' as const, mimeType: 'text/plain',
}] };
beforeEach(() => {
  vi.clearAllMocks();
  state.sessions = [{ id: 'file-task', title: 'file-task', status: 'active', workingDir: '/synthetic-project', workspaceKind: 'project' } as Session];
  resetDirtyWorktreePreflightCache();
  state.confirm.mockResolvedValue(true);
  state.confirmWithCheckboxes.mockResolvedValue({ ok: true, checkedIds: ['discard-changes'] });
  state.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: false, dirty: false });
  state.setStatus.mockResolvedValue({ status: 'archived' });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    binding: { resolveSession: vi.fn(async () => ({ attached: false })) },
    worktreeRemovalPreview: state.worktreeRemovalPreview,
    cleanupStagedChatAttachments: state.cleanupAttachments.mockResolvedValue(undefined),
  } });
  discardDraft('file-task'); state.cleanupAttachments.mockClear(); state.onClose = null; state.tabSessions = [];
});
afterEach(() => { discardDraft('file-task'); setDataOwnerGeneration(null); cleanup(); });

it.each(['unchanged', 'changed', 'returned'] as const)(
  'remembers and opens a created session only in the originating account generation (%s)',
  async (outcome) => {
    const owner = 'workdir-create-' + outcome;
    const otherOwner = owner + '-other';
    setDataOwnerGeneration(owner);
    const created = Promise.withResolvers<{ id: string }>();
    state.createSession.mockReturnValueOnce(created.promise);
    render(<WorkdirBrowseRoute />);
    await act(async () => {
      const creating = state.onCreateNew!('cc');
      expect(state.createSession).toHaveBeenCalledOnce();
      if (outcome !== 'unchanged') setDataOwnerGeneration(otherOwner);
      if (outcome === 'returned') setDataOwnerGeneration(owner);
      created.resolve({ id: 'new-file-task' });
      await creating;
    });
    expect(getLastCreatedTaskWorkspace(otherOwner)).not.toBeTruthy();
    if (outcome === 'unchanged') {
      expect(getLastCreatedTaskWorkspace(owner)?.workingDir).toBe('/synthetic-project');
      expect(state.navigate).toHaveBeenCalledWith('/cc-agent/files/new-file-task', { replace: true });
    } else {
      expect(getLastCreatedTaskWorkspace(owner)).not.toBeTruthy();
      expect(state.navigate).not.toHaveBeenCalled();
    }
  },
);
it.each([false, true])('tells the editor whether the disk was checked before autosaving (%s)', (ready) => {
  state.autosaveReady = ready;
  render(<WorkdirBrowseRoute />);
  expect(state.editorAutosaveReady).toBe(ready);
});

describe('file-view session tab archive', () => {
  it('keeps the task when unsaved edits block moving to a neighbor in another folder', async () => {
    const [current] = state.sessions;
    state.sessions = [
      current!,
      { ...current!, id: 'same-folder' },
      { ...current!, id: 'worktree', workingDir: `${current!.workingDir}-worktree`, projectDir: current!.workingDir },
    ];
    state.confirmSwitchAway.mockResolvedValue(false);
    try {
      render(<WorkdirBrowseRoute />);
      await act(async () => { await state.onClose!('file-task', 'worktree'); });
      expect(state.confirmSwitchAway).toHaveBeenCalledOnce();
      expect(state.setStatus).not.toHaveBeenCalled();
      expect(state.navigate).not.toHaveBeenCalled();

      await act(async () => { await state.onClose!('file-task', 'same-folder'); });
      expect(state.confirmSwitchAway).toHaveBeenCalledOnce();
      expect(state.setStatus).toHaveBeenCalledWith('file-task', 'archived');
    } finally {
      state.confirmSwitchAway.mockReset().mockResolvedValue(true);
    }
  });

  it('prompts before archiving the last task when unsaved edits exist', async () => {
    state.confirmSwitchAway.mockResolvedValue(false);
    try {
      render(<WorkdirBrowseRoute />);
      await act(async () => { await state.onClose!('file-task', null); });
      expect(state.confirmSwitchAway).toHaveBeenCalledOnce();
      expect(state.confirm).not.toHaveBeenCalled();
      expect(state.setStatus).not.toHaveBeenCalled();
      expect(state.navigate).not.toHaveBeenCalled();

      state.confirmSwitchAway.mockResolvedValue(true);
      await act(async () => { await state.onClose!('file-task', null); });
      expect(state.confirmSwitchAway).toHaveBeenCalledTimes(2);
      expect(state.confirm).toHaveBeenCalledOnce();
      expect(state.setStatus).toHaveBeenCalledWith('file-task', 'archived');
      expect(state.navigate).toHaveBeenCalledWith('/cc-agent', { replace: true });
    } finally {
      state.confirmSwitchAway.mockReset().mockResolvedValue(true);
    }
  });

  it('stops a linked automation before closing its tab and deletes it only after archiving', async () => {
    const linked = { id: 'daily', name: 'Daily', deviceId: null, targetSessionId: 'file-task', deletable: true };
    const active = { ...linked, source: 'user', status: 'active', createdAt: 10, updatedAt: 10 };
    const paused = { ...active, status: 'paused', updatedAt: 20 };
    const schedule = {
      get: vi.fn().mockResolvedValueOnce(active).mockResolvedValueOnce(paused),
      pause: vi.fn().mockResolvedValue(paused),
      delete: vi.fn().mockResolvedValue(undefined),
    };
    Object.assign(window.electronAPI, { maker: { schedule } });
    vi.mocked(loadActiveBoundSchedules).mockResolvedValueOnce(new Map([['file-task', [linked]]]));
    state.confirmWithCheckboxes.mockResolvedValueOnce({ ok: true, checkedIds: ['delete-schedules'] });
    render(<WorkdirBrowseRoute />);
    await act(async () => { await state.onClose!('file-task', 'neighbor'); });
    expect(schedule.pause).toHaveBeenCalledWith('daily');
    expect(state.setStatus).toHaveBeenCalledWith('file-task', 'archived');
    expect(schedule.delete).toHaveBeenCalledWith('daily');
    expect(state.refreshInBackground).toHaveBeenCalledWith('all', 'workdir-browse-archive');
    expect(schedule.pause.mock.invocationCallOrder[0]).toBeLessThan(state.setStatus.mock.invocationCallOrder[0]);
    expect(state.setStatus.mock.invocationCallOrder[0]).toBeLessThan(schedule.delete.mock.invocationCallOrder[0]);
  });

  it.each(['archived', 'active'] as const)('keeps %s Worker file navigation on the correct session', async status => {
    state.sessions = [{ ...state.sessions[0], orcaRole: 'worker', status } as Session];
    const getByWorkerSession = vi.fn(async () => ({ leadSessionId: 'old-lead' }));
    Object.assign(window.electronAPI, { localDb: { orcaWorkflows: { getByWorkerSession } } });
    await act(async () => { render(<WorkdirBrowseRoute />); });
    if (status === 'archived') {
      expect(getByWorkerSession).not.toHaveBeenCalled();
      expect(state.navigate).not.toHaveBeenCalled();
    } else {
      expect(getByWorkerSession).toHaveBeenCalledWith('file-task');
      expect(state.navigate).toHaveBeenCalledWith('/cc-agent/files/old-lead', { replace: true });
    }
  });

  it.each(['archive', 'cancel', 'failure', 'archive-discard', 'cancel-discard', 'failure-discard'] as const)('keeps unsent content after %s', async (outcome) => {
    saveDraft('file-task', draft);
    const discard = outcome.endsWith('-discard');
    const cancelled = outcome.startsWith('cancel');
    if (discard) state.worktreeRemovalPreview.mockResolvedValue({ hasWorktree: true, dirty: true, canDiscardChanges: true });
    if (cancelled) {
      state.confirm.mockResolvedValue(false);
      state.confirmWithCheckboxes.mockResolvedValue({ ok: false, checkedIds: ['discard-changes'] });
    }
    if (outcome.startsWith('failure')) state.setStatus.mockRejectedValueOnce(new Error('write failed'));
    render(<WorkdirBrowseRoute />);
    expect(state.onClose).toBeTypeOf('function');
    await act(async () => { await state.onClose!('file-task', 'neighbor'); });
    expect(getDraft('file-task')).toEqual(draft);
    expect(state.cleanupAttachments).not.toHaveBeenCalled();
    if (discard) expect(state.confirmWithCheckboxes).toHaveBeenCalledOnce();
    else expect(state.confirm).toHaveBeenCalledOnce();
    if (cancelled) expect(state.setStatus).not.toHaveBeenCalled();
    else if (discard) expect(state.setStatus).toHaveBeenCalledWith('file-task', 'archived', undefined, true);
    else expect(state.setStatus).toHaveBeenCalledWith('file-task', 'archived');
    if (outcome.startsWith('archive')) expect(state.navigate).toHaveBeenCalledWith('/cc-agent/files/neighbor', { replace: true });
    else expect(state.navigate).not.toHaveBeenCalled();
  });
});

describe('file-view same-project session tabs on Windows path casing', () => {
  it('lists tasks with different folder casings together on Windows', () => {
    Object.assign(window.electronAPI, { platform: 'win32' });
    state.sessions = [
      { id: 'file-task', title: 'lower', status: 'active', workingDir: 'd:/ai/project', workspaceKind: 'project', updatedAt: '2026-06-15T00:00:02.000Z' } as Session,
      { id: 'upper-task', title: 'upper', status: 'active', workingDir: 'D:/AI/Project', workspaceKind: 'project', updatedAt: '2026-06-15T00:00:01.000Z' } as Session,
      { id: 'other-task', title: 'other', status: 'active', workingDir: 'D:/AI/Other', workspaceKind: 'project', updatedAt: '2026-06-15T00:00:03.000Z' } as Session,
    ];
    render(<WorkdirBrowseRoute />);
    expect(state.tabSessions.map((s) => s.id)).toEqual(['file-task', 'upper-task']);
  });

  it.each(['darwin', 'linux'] as const)('keeps folder casings separate in session tabs on %s', (platform) => {
    Object.assign(window.electronAPI, { platform });
    state.sessions = [
      { id: 'file-task', title: 'lower', status: 'active', workingDir: 'd:/ai/project', workspaceKind: 'project', updatedAt: '2026-06-15T00:00:02.000Z' } as Session,
      { id: 'upper-task', title: 'upper', status: 'active', workingDir: 'D:/AI/Project', workspaceKind: 'project', updatedAt: '2026-06-15T00:00:01.000Z' } as Session,
    ];
    render(<WorkdirBrowseRoute />);
    expect(state.tabSessions.map((s) => s.id)).toEqual(['file-task']);
  });
});
