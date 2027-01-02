// @vitest-environment jsdom

import { act, cleanup, fireEvent, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialogProvider, useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { makerChatStore } from '@/lib/makerChatStore';
import { summarizeWorktreesForRemoval } from '@/lib/worktreeRemovalWarning';
import { __testing as owner, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import type { Session } from '@/lib/ccAgent.types';
import * as sessionService from '@/lib/sessionService';
import { toast } from '@/lib/toast';
import {
  getOfflineInboxIntent,
  resetOfflineInboxIntents,
} from '@/features/device-link/offlineInboxIntentsStore';
import { useBulkSessionArchive } from '../hooks/useBulkSessionArchive';
import { loadSidebarCallback } from './loadSidebarCallback';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/lib/sessionService', () => ({
  resolveStatusWriteTarget: vi.fn(async () => ({ kind: 'local' as const })),
  setStatus: vi.fn(),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { closeSessionQuery: vi.fn(), purgeSession: vi.fn() },
}));
vi.mock('@/lib/worktreeRemovalWarning', () => ({
  summarizeWorktreesForRemoval: vi.fn(async () => ({
    dirtyCount: 0,
    gitOperationCount: 0,
    unverifiedCount: 0,
  })),
}));
vi.mock('@/features/scheduler/lib/archiveScheduleWarning', () => ({
  archiveScheduleWarningMany: vi.fn(async () => ''),
}));
vi.mock('@/lib/toast', () => ({
  toast: { warning: vi.fn(), success: vi.fn(), error: vi.fn() },
}));

const session = (id: string, extra?: Partial<Session>) =>
  ({ id, title: id, status: 'active', ...extra }) as Session;

const offline = session('remote', {
  deviceLinkDeviceId: 'device-A',
  deviceLinkConnectionStatus: 'disconnected',
});
const upsert = vi.fn(async () => []);

function setup(action: 'delete' | 'archive', selectedSessions: Session[], withDialog = false) {
  const common = {
    bulkActionPending: null,
    selectedSessions,
    runningSessionIds: new Set<string>(),
    viewedSessionId: selectedSessions[0].id,
    refreshSessions: vi.fn(async () => undefined),
    setBulkActionPending: vi.fn(),
    setSelectedSessionIds: vi.fn(),
    setSelectionAnchorSessionId: vi.fn(),
    discardComposerDraft: vi.fn(),
    patchLocal: vi.fn(),
    navigate: vi.fn(),
  };
  const { result } = renderHook(() => {
    const { confirm } = useConfirmDialog();
    const confirmDialog = withDialog ? confirm : async () => true;
    const archive = useBulkSessionArchive({ ...common, confirmDialog });
    return { archive, confirmDialog };
  }, { wrapper: ConfirmDialogProvider });
  if (action === 'archive') return { ...common, run: result.current.archive };
  const run: () => Promise<void> = loadSidebarCallback('handleBulkDelete', {
    ...common, makerChatStore, sessionService, summarizeWorktreesForRemoval, toast,
    isRemoteSessionWriteBlocked: () => false,
    t: (key: string) => key,
    getVisibleSidebarSessionIds: () => selectedSessions.map(s => s.id),
    sidebarScrollRef: { current: null },
    confirmDialog: result.current.confirmDialog,
    cleanupSessionLayoutPrefs: vi.fn(),
    resolveSessionRemovalRedirect: async () => '/cc-agent',
    canRedirectAfterDelete: () => true,
    isRemoteSessionDeletionUnknown: () => false,
    log: { warn: vi.fn(), error: vi.fn() },
  });
  return { ...common, run };
}

describe('bulk session actions across account changes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setDataOwnerGeneration('account-A');
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        binding: { resolveSession: vi.fn(async () => ({ attached: false })) },
        cleanupSessionImages: vi.fn(async () => undefined),
        deviceLink: { offlineInboxIntents: { upsert } },
      },
    });
    vi.mocked(sessionService.setStatus).mockImplementation(async (id, status) => ({ ...session(id), status }));
  });

  afterEach(() => {
    cleanup();
    resetOfflineInboxIntents();
    owner.reset();
  });

  it.each([
    ['delete', session('same-id'), 'confirmDelete'],
    ['archive', session('same-id'), 'confirmArchive'],
    ['archive', offline, 'confirmArchive'],
  ] as const)('cancels %s of %s if the account changes while confirming', async (action, row, key) => {
    const batch = setup(action, [row], true);
    let pending!: Promise<void>;
    await act(async () => { pending = batch.run(); });
    const button = await screen.findByText('ccAgent.sidebar.bulkSelection.' + key + '.confirm');
    act(() => { setDataOwnerGeneration('account-B'); });
    if (button.isConnected) fireEvent.click(button);
    await act(async () => { await pending; });
    expect(sessionService.setStatus).not.toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
    expect(getOfflineInboxIntent('device-A', 'remote')).toBeUndefined();
    expect(batch.setBulkActionPending).not.toHaveBeenCalled();
    expect(batch.navigate).not.toHaveBeenCalled();
    await waitFor(() => expect(button.isConnected).toBe(false));
  });

  it.each(['delete', 'archive'] as const)('stops %s if the owner changes while resolving the target', async action => {
    const batch = setup(action, [session('same-id')]);
    vi.mocked(sessionService.resolveStatusWriteTarget).mockImplementationOnce(async () => {
      setDataOwnerGeneration('account-B');
      setDataOwnerGeneration('account-A');
      return { kind: 'local' };
    });
    await batch.run();
    expect(sessionService.setStatus).not.toHaveBeenCalled();
    expect(batch.setBulkActionPending).toHaveBeenLastCalledWith(null);
  });

  it.each(['delete', 'archive'] as const)('stops %s and skips cleanup after the first write changes account', async action => {
    const rows = [session('first'), session('second')];
    if (action === 'archive') rows.push(offline);
    const batch = setup(action, rows);
    vi.mocked(sessionService.setStatus).mockImplementationOnce(async (id, status) => {
      setDataOwnerGeneration('account-B');
      return { ...session(id), status };
    });
    await batch.run();
    expect(sessionService.setStatus).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sessionService.setStatus).mock.calls[0][0]).toBe('first');
    expect(upsert).not.toHaveBeenCalled();
    expect(makerChatStore.purgeSession).not.toHaveBeenCalled();
    expect(batch.discardComposerDraft).not.toHaveBeenCalled();
    expect(batch.patchLocal).not.toHaveBeenCalled();
    expect(batch.refreshSessions).not.toHaveBeenCalled();
    expect(batch.setSelectedSessionIds).not.toHaveBeenCalled();
    expect(batch.navigate).not.toHaveBeenCalled();
    expect(batch.setBulkActionPending).toHaveBeenLastCalledWith(null);
  });

  it('does not continue archiving after an offline write returns to another account', async () => {
    const batch = setup('archive', [offline, session('next')]);
    upsert.mockImplementationOnce(async () => {
      setDataOwnerGeneration('account-B');
      resetOfflineInboxIntents();
      return [];
    });
    await batch.run();
    expect(upsert).toHaveBeenCalledOnce();
    expect(sessionService.setStatus).not.toHaveBeenCalled();
    expect(makerChatStore.purgeSession).not.toHaveBeenCalled();
    expect(batch.setBulkActionPending).toHaveBeenLastCalledWith(null);
  });
});
