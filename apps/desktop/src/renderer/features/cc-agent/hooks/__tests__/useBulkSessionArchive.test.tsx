// @vitest-environment jsdom
import { useState } from 'react';
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { useBulkSessionArchive } from '../useBulkSessionArchive';
import { discardDraft, getDraft, plainTextToTiptapDoc, saveDraft } from '@/lib/composerDraftStore';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import {
  getOfflineInboxIntent,
  resetOfflineInboxIntents,
} from '@/features/device-link/offlineInboxIntentsStore';
import { summarizeWorktreesForRemoval } from '@/lib/worktreeRemovalWarning';
const mocks = vi.hoisted(() => ({ confirm: vi.fn(), cleanupAttachments: vi.fn(), patchLocal: vi.fn(), navigate: vi.fn(), refresh: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/sessionService', () => ({ resolveStatusWriteTarget: vi.fn(), setStatus: vi.fn() }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { closeSessionQuery: vi.fn(), purgeSession: vi.fn() } }));
vi.mock('@/lib/worktreeRemovalWarning', () => ({
  summarizeWorktreesForRemoval: vi.fn(async () => ({ dirtyCount: 0, gitOperationCount: 0, unverifiedCount: 0 })),
}));
vi.mock('@/features/scheduler/lib/archiveScheduleWarning', () => ({ archiveScheduleWarningMany: vi.fn(async () => '') }));
vi.mock('@/lib/toast', () => ({ toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn() } }));
const session = (id: string) => ({ id, title: id, status: 'active' } as Session);
const draft = { text: plainTextToTiptapDoc('unsent selection text'), attachments: [{
  id: 'attachment', name: 'notes.txt', path: 'synthetic-9794-selection.bin', ext: 'txt', size: 5,
  category: 'text' as const, mimeType: 'text/plain',
}] };
function mount(sessions = [session('selected')], runningSessionIds = new Set<string>()) {
  return renderHook(() => {
    const [pending, setBulkActionPending] = useState<'archive' | 'delete' | null>(null);
    const [selected, setSelectedSessionIds] = useState(new Set(sessions.map(s => s.id)));
    const [anchor, setSelectionAnchorSessionId] = useState<string | null>('selected');
    const archive = useBulkSessionArchive({ bulkActionPending: pending, selectedSessions: sessions,
      runningSessionIds, confirmDialog: mocks.confirm, patchLocal: mocks.patchLocal,
      refreshSessions: mocks.refresh, viewedSessionId: 'selected', navigate: mocks.navigate,
      setBulkActionPending, setSelectedSessionIds, setSelectionAnchorSessionId });
    return { archive, selected, anchor, pending };
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
    binding: { resolveSession: vi.fn(async () => ({ attached: false })) },
    cleanupStagedChatAttachments: mocks.cleanupAttachments.mockResolvedValue(undefined),
  } });
  for (const id of ['selected', 'other']) discardDraft(id);
  mocks.cleanupAttachments.mockClear();
  mocks.confirm.mockResolvedValue(true); mocks.refresh.mockResolvedValue(undefined);
  vi.mocked(sessionService.resolveStatusWriteTarget).mockResolvedValue({ kind: 'local' });
  vi.mocked(sessionService.setStatus).mockImplementation(async (id, status) => ({ ...session(id), status }));
});
afterEach(() => { for (const id of ['selected', 'other']) discardDraft(id); cleanup(); });
describe('sidebar multi-selection archive', () => {
  it('does not start archive writes when a selected task gains an annotation during confirmation', async () => {
    const preview = document.createElement('button');
    preview.dataset.previewAnnotationUnsaved = 'true';
    preview.dataset.previewHost = 'selected';
    mocks.confirm.mockImplementationOnce(async () => {
      document.body.append(preview);
      return true;
    });
    const { result } = mount([session('selected'), session('other')]);
    try {
      await act(() => result.current.archive());
      expect(document.activeElement).toBe(preview);
      expect(sessionService.setStatus).not.toHaveBeenCalled();
      expect(mocks.navigate).not.toHaveBeenCalled();
      expect([...result.current.selected]).toEqual(['selected', 'other']);
    } finally {
      preview.remove();
    }
  });

  it.each(['local', 'device-link', 'cancel', 'failure'] as const)('keeps drafts on %s', async (mode) => {
    saveDraft('selected', draft);
    if (mode === 'device-link') vi.mocked(sessionService.resolveStatusWriteTarget).mockResolvedValue({ kind: 'device-link', deviceId: 'peer' });
    if (mode === 'cancel') mocks.confirm.mockResolvedValue(false);
    if (mode === 'failure') vi.mocked(sessionService.setStatus).mockRejectedValueOnce(new Error('write failed'));
    const { result } = mount();
    await act(async () => { await result.current.archive(); });
    expect(getDraft('selected')).toEqual(draft);
    expect(mocks.cleanupAttachments).not.toHaveBeenCalled();
    expect(result.current.pending).toBeNull();
    if (mode === 'cancel') expect(sessionService.setStatus).not.toHaveBeenCalled();
    else expect(sessionService.setStatus).toHaveBeenCalledWith('selected', 'archived',
      mode === 'device-link' ? { kind: 'device-link', deviceId: 'peer' } : { kind: 'local' });
    if (mode === 'local') expect(mocks.patchLocal).toHaveBeenCalledWith('selected', { status: 'archived', pinnedAt: null });
    else expect(mocks.patchLocal).not.toHaveBeenCalled();
    expect(result.current.selected.has('selected')).toBe(mode === 'cancel' || mode === 'failure');
    if (mode === 'local' || mode === 'device-link') expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent');
    else expect(mocks.navigate).not.toHaveBeenCalled();
  });
  it('only clears successful selection rows after a partial write failure', async () => {
    saveDraft('selected', draft); saveDraft('other', draft);
    vi.mocked(sessionService.setStatus).mockRejectedValueOnce(new Error('write failed'));
    const { result } = mount([session('selected'), session('other')]);
    await act(async () => { await result.current.archive(); });
    expect([...result.current.selected]).toEqual(['selected']);
    expect(getDraft('selected')).toEqual(draft); expect(getDraft('other')).toEqual(draft);
    expect(mocks.cleanupAttachments).not.toHaveBeenCalled();
  });
  it('queues tasks on an offline computer and archives the rest', async () => {
    resetOfflineInboxIntents();
    const offline = { ...session('other'), deviceLinkDeviceId: 'peer',
      deviceLinkConnectionStatus: 'disconnected' } as Session;
    const { result } = mount([session('selected'), offline]);
    await act(async () => { await result.current.archive(); });
    expect(toast.warning).not.toHaveBeenCalled();
    expect(sessionService.setStatus).toHaveBeenCalledTimes(1);
    expect(sessionService.setStatus).toHaveBeenCalledWith('selected', 'archived', { kind: 'local' });
    expect(summarizeWorktreesForRemoval).toHaveBeenCalledExactlyOnceWith([session('selected')], 'archive');
    expect(getOfflineInboxIntent('peer', 'other')?.kind).toBe('archive');
    expect(toast.success).toHaveBeenCalledWith(
      'ccAgent.sidebar.bulkSelection.archived ccAgent.sidebar.offlineArchive.queuedMany');
    expect(result.current.selected.size).toBe(0);
    resetOfflineInboxIntents();
  });
  it('leaves a running selection untouched without confirmation or writes', async () => {
    saveDraft('selected', draft);
    const { result } = mount([session('selected')], new Set(['selected']));
    await act(async () => { await result.current.archive(); });
    expect(mocks.confirm).not.toHaveBeenCalled(); expect(sessionService.setStatus).not.toHaveBeenCalled();
    expect(getDraft('selected')).toEqual(draft);
  });
  it('shows the Git-operation warning instead of the uncommitted-changes warning when a clean tree has an active rebase', async () => {
    vi.mocked(summarizeWorktreesForRemoval).mockResolvedValueOnce({
      dirtyCount: 0,
      gitOperationCount: 1,
      unverifiedCount: 0,
    });
    const { result } = mount([session('selected')]);
    await act(async () => { await result.current.archive(); });
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringContaining('ccAgent.sidebar.bulkSelection.confirmArchive.gitOperationWorktreeWarning'),
    }));
    expect(mocks.confirm.mock.calls[0][0].description).not.toContain('dirtyWorktreeWarning');
  });
  it('logs refresh failure and still finishes navigation, selection clear, and toast after archive writes succeed', async () => {
    const logToMain = vi.fn();
    Object.assign(window.electronAPI, { logToMain });
    mocks.refresh.mockRejectedValueOnce(
      new Error("Error invoking remote method 'local-db:sessions:list': Error: db worker RPC timeout"),
    );
    const { result } = mount([session('selected')]);
    await act(async () => { await result.current.archive(); });
    expect(mocks.navigate).toHaveBeenCalledWith('/cc-agent');
    expect(result.current.selected.size).toBe(0);
    expect(result.current.anchor).toBeNull();
    expect(result.current.pending).toBeNull();
    expect(toast.success).toHaveBeenCalledWith('ccAgent.sidebar.bulkSelection.archived');
    expect(logToMain).toHaveBeenCalledWith(
      'error',
      'CCAgentSidebarUpper',
      expect.stringContaining('[bulk session archive] refresh sessions failed'),
    );
    expect(logToMain).toHaveBeenCalledWith(
      'error',
      'CCAgentSidebarUpper',
      expect.stringContaining('db worker RPC timeout'),
    );
  });
});

it('unsupported binding status does not dispatch archive for the local task', async () => {
  Object.assign(window.electronAPI, { hostClientMode: true });
  vi.mocked(window.electronAPI.binding.resolveSession).mockRejectedValueOnce(
    Object.assign(new Error('unsupported'), { code: 'UNSUPPORTED_CAPABILITY' }),
  );
  const { result } = mount();
  await act(async () => { await result.current.archive(); });
  expect(sessionService.setStatus).not.toHaveBeenCalled();
});
