// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { forwardRef, useImperativeHandle, useState, useSyncExternalStore } from 'react';
import { createMemoryRouter, Outlet, RouterProvider, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDataOwnerGeneration, setDataOwnerGeneration, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

const confirmMock = vi.fn();

const stableT = (key: string) => key;
vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: stableT, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/contexts/AuthContext', () => {
  const auth = { user: { membershipKind: 'personal', orgSlug: null } };
  return {
    useAuth: () => {
      useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
      return auth;
    },
  };
});
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: confirmMock }) }));
vi.mock('@/hooks/useCCSessions', () => {
  const sessions = { createSession: vi.fn() };
  return { useCCSessions: () => sessions };
});
vi.mock('@/components/chat/MarkdownRenderer', () => ({ MarkdownRenderer: ({ content }: { content: string }) => <div>{content}</div> }));
vi.mock('@/components/markdown/PlaintextEditor', () => ({
  PlaintextEditor: forwardRef(function MockPlaintextEditor(
    { initialValue, onChange }: { initialValue: string; onChange?: (v: string) => void },
    ref,
  ) {
    const [val, setVal] = useState(initialValue);
    useImperativeHandle(ref, () => ({ getValue: () => val }), [val]);
    return (
      <textarea
        data-testid="plaintext-editor"
        value={val}
        onChange={(e) => {
          setVal(e.target.value);
          onChange?.(e.target.value);
        }}
      />
    );
  }),
}));
vi.mock('../hooks/useSkillhub', () => {
  const state = { skills: [makeSkill()], bootstrapped: true, loading: false };
  return {
    useSkillhub: () => state,
    refresh: vi.fn().mockResolvedValue([]),
    clearHistory: vi.fn(),
    clearLastEntryId: vi.fn(),
    setLastEntryId: vi.fn(),
  };
});
vi.mock('../hooks/useSkillFolderHash', () => ({
  useSkillFolderHash: () => ({ folderHash: 'hash-1', loading: false }),
  invalidateHash: vi.fn(),
}));
vi.mock('../hooks/useSkillPublishComparison', () => {
  const state = { comparison: { status: 'unavailable' }, refresh: vi.fn() };
  return { useSkillPublishComparison: () => state };
});
vi.mock('../hooks/useRejectionFeedback', () => {
  const publication = { result: null, setResult: vi.fn() };
  const rejection = { result: null, open: vi.fn(), dismiss: vi.fn() };
  return { usePublicationFeedback: () => publication, useRejectionFeedback: () => rejection };
});
vi.mock('../hooks/useSkillSync', () => ({ triggerIncrementalSync: vi.fn() }));
vi.mock('../components/LocalSkillControls', () => ({ LocalSkillControls: () => null }));
vi.mock('../components/PlatformTagSelector', () => ({ PlatformTagSelector: () => null }));
vi.mock('../SkillhubDiffPanel', () => ({ SkillhubDiffPanel: () => null }));
vi.mock('../ScanResultDialog', () => ({ ScanResultDialog: () => null }));

vi.mock('../hooks/useMarketManagement', () => ({ useMarketManagement: () => ({}), MarketManagementDialogs: () => null }));
vi.mock('../hooks/useMarketSkillUpdate', () => ({ useMarketSkillUpdate: () => ({ updatingNames: new Set() }) }));
vi.mock('../components/InstallTargetPicker', () => ({ InstallTargetPicker: () => null }));
vi.mock('../SkillhubMarketDetailView', () => ({ SkillhubMarketDetailView: () => <div>Market Page</div> }));

import { SkillhubDetailRoute } from '../SkillhubDetailRoute';
import { SkillhubDetailView } from '../SkillhubDetailView';
import { buildLocalSkillRoute } from '../lib/localRoutes';

function makeSkill(id = 'alpha-skill'): SkillhubSkill {
  return {
    id,
    urlKey: id,
    engine: 'claude-code',
    linkedEngines: [],
    kind: 'skill',
    scope: 'global',
    name: id,
    absolutePath: `/fixture/${id}`,
    mdPath: `/fixture/${id}/SKILL.md`,
    files: [{ name: 'SKILL.md', kind: 'file' }],
    registryEntry: null,
  };
}

function SidebarShell() {
  const navigate = useNavigate();
  return (
    <div>
      <button type="button" onClick={() => navigate('/cc-agent')}>
        Sidebar Tasks
      </button>
      <button type="button" onClick={() => navigate('/login', { replace: true })}>
        Go Login
      </button>
      <Outlet />
    </div>
  );
}

function renderDetailRoute() {
  window.electronAPI.skillhub.info = vi.fn().mockResolvedValue({
    success: true,
    info: { name: 'alpha-skill', authorName: 'Owner', isCreator: true, latestVersion: '1.0.0' },
  });
  return renderWithRouter([buildLocalSkillRoute(makeSkill())], <SkillhubDetailRoute />);
}

function pendingConfirm() {
  let resolve!: (ok: boolean) => void;
  let signal: AbortSignal | undefined;
  confirmMock.mockImplementationOnce((_options: unknown, nextSignal?: AbortSignal) => {
    signal = nextSignal;
    return new Promise<boolean>((done) => {
      resolve = done;
      nextSignal?.addEventListener('abort', () => done(false), { once: true });
    });
  });
  return { resolve: (ok: boolean) => resolve(ok), aborted: () => signal?.aborted };
}

async function editDraft(text: string) {
  expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
  fireEvent.change(await screen.findByTestId('plaintext-editor'), { target: { value: text } });
}

function draftText() {
  return (screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value;
}

function renderWithRouter(
  initialEntries = ['/skillhub/detail'],
  detail = <SkillhubDetailView entryOverride={makeSkill()} />,
) {
  const router = createMemoryRouter(
    [
      {
        path: '/',
        element: <SidebarShell />,
        children: [
          { path: 'skillhub/detail', element: detail },
          { path: 'cc-agent', element: <div>Tasks Page</div> },
          { path: 'cc-agent/:taskId', element: <div>Notified Task</div> },
          { path: 'login', element: <div>Login Page</div> },
        ],
      },
    ],
    { initialEntries },
  );
  return { router, ...render(<RouterProvider router={router} />) };
}

describe('SkillhubDetailView route leave confirmation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    confirmMock.mockReset();
    setDataOwnerGeneration('owner-a', 1);
    confirmMock.mockResolvedValue(false);
    vi.stubGlobal('electronAPI', {
      openPath: vi.fn(),
      showItemInFolder: vi.fn(),
      skillhub: {
        readSkill: vi.fn().mockResolvedValue({ success: true, content: '# ALPHA SKILL MD' }),
        readSiblingFile: vi.fn().mockResolvedValue({ success: true, content: 'sibling' }),
        readRaw: vi.fn().mockResolvedValue({ success: true, content: '# ALPHA SKILL MD' }),
        writeFile: vi.fn().mockResolvedValue({ success: true }),
        validateFrontmatter: vi.fn().mockResolvedValue({ success: true, issues: [] }),
        listChildren: vi.fn().mockResolvedValue({
          success: true,
          entries: [{ name: 'SKILL.md', kind: 'file' }],
        }),
        info: vi.fn().mockResolvedValue({ success: false }),
        listPublishedVersions: vi.fn().mockResolvedValue({ success: false }),
        listCategories: vi.fn().mockResolvedValue({ success: true, categories: [] }),
        getUsageSummary: vi.fn().mockResolvedValue({ success: false, error: 'none' }),
        onUsageAnalyticsRefreshed: () => () => {},
        onPublishProgress: () => () => {},
      },
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('asks for confirmation when leaving via sidebar with unsaved edits and keeps the draft if cancelled', async () => {
    const { router } = renderWithRouter();

    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const editor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# ALPHA UNSAVED DRAFT' } });

    let resolveFirst!: (ok: boolean) => void;
    confirmMock.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveFirst = resolve; }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));

    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(confirmMock).toHaveBeenCalledWith({
      title: 'skillhub.detail.discardDialog.title',
      description: 'skillhub.detail.discardDialog.description',
      confirmText: 'skillhub.detail.discardDialog.confirm',
      cancelText: 'skillhub.detail.discardDialog.cancel',
    }, expect.any(AbortSignal));
    resolveFirst(false);
    await waitFor(() => {
      expect([...router.state.blockers.values()].every((b) => b.state === 'unblocked')).toBe(true);
    });
    expect(screen.queryByText('Tasks Page')).toBeNull();
    expect((screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value).toBe('# ALPHA UNSAVED DRAFT');

    let resolveSecond!: (ok: boolean) => void;
    confirmMock.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveSecond = resolve; }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(2));
    await act(async () => {
      resolveSecond(true);
      await Promise.resolve();
    });

    expect(await screen.findByText('Tasks Page')).toBeTruthy();
    expect(router.state.location.pathname).toBe('/cc-agent');
    expect(confirmMock).toHaveBeenCalledTimes(2);
  });

  it('leaves immediately without confirmation when edit mode has no unsaved changes', async () => {
    renderWithRouter();

    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    await screen.findByTestId('plaintext-editor');

    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));

    expect(await screen.findByText('Tasks Page')).toBeTruthy();
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('prompts only once when switching source with unsaved edits', async () => {
    const { router } = renderDetailRoute();
    await editDraft('# ALPHA DRAFT FOR MARKET');
    const market = await screen.findByRole('button', { name: 'skillhub.unifiedDetail.market' });
    confirmMock.mockResolvedValueOnce(false);
    fireEvent.click(market);
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect([...router.state.blockers.values()].every((b) => b.state === 'unblocked')).toBe(true));
    expect(draftText()).toBe('# ALPHA DRAFT FOR MARKET');

    confirmMock.mockResolvedValueOnce(true);
    fireEvent.click(market);
    expect(await screen.findByText('Market Page')).toBeTruthy();
    expect(confirmMock).toHaveBeenCalledTimes(2);
  });

  it('preserves the editor under the real detail route when the same account refreshes', async () => {
    renderDetailRoute();
    await editDraft('# BEFORE REFRESH');
    await act(async () => { setDataOwnerGeneration('owner-a', 2); });
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(draftText()).toBe('# BEFORE REFRESH');
    expect(screen.queryByText('Tasks Page')).toBeNull();
  });

  it('keeps the open confirmation and draft through a same-account refresh', async () => {
    renderDetailRoute();
    await editDraft('# PENDING REFRESH');
    const dialog = pendingConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    await act(async () => { setDataOwnerGeneration('owner-a', 2); });
    expect(dialog.aborted()).toBe(false);
    await act(async () => { dialog.resolve(false); });
    expect(draftText()).toBe('# PENDING REFRESH');
    expect(confirmMock).toHaveBeenCalledTimes(1);
  });

  it('drops the old draft and pending navigation on a real account change', async () => {
    const { router } = renderDetailRoute();
    await editDraft('# PREVIOUS OWNER');
    const dialog = pendingConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    await act(async () => { setDataOwnerGeneration('owner-b', 2); });
    expect(dialog.aborted()).toBe(true);
    expect(screen.queryByTestId('plaintext-editor')).toBeNull();
    expect(router.state.location.pathname).toBe('/skillhub/detail');
  });

  it.each([true, false])('only honors the newer notification over a market switch (confirm=%s)', async (allowed) => {
    const { router } = renderDetailRoute();
    await editDraft('# LAST DESTINATION');
    const dialog = pendingConfirm();
    const visits: string[] = [];
    let lastKey = router.state.location.key;
    const unsubscribe = router.subscribe(({ location }) => {
      if (location.key === lastKey) return;
      lastKey = location.key;
      visits.push(location.pathname + location.search);
    });
    try {
      fireEvent.click(await screen.findByRole('button', { name: 'skillhub.unifiedDetail.market' }));
      await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
      await act(async () => { await router.navigate('/cc-agent/notified-task'); });
      await act(async () => { dialog.resolve(allowed); });
      expect(confirmMock).toHaveBeenCalledTimes(1);
      expect(visits).toEqual(allowed ? ['/cc-agent/notified-task'] : []);
      if (!allowed) {
        expect(draftText()).toBe('# LAST DESTINATION');
        expect([...router.state.blockers.values()].every((b) => b.state === 'unblocked')).toBe(true);
      }
    } finally {
      unsubscribe();
    }
  });

  it('does not open duplicate confirmation dialogs on repeated sidebar clicks while one is pending', async () => {
    renderWithRouter();

    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const editor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# ALPHA PENDING CONFIRM' } });

    let resolveConfirm!: (ok: boolean) => void;
    confirmMock.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { resolveConfirm = resolve; }),
    );

    const sidebarButton = screen.getByRole('button', { name: 'Sidebar Tasks' });
    fireEvent.click(sidebarButton);
    fireEvent.click(sidebarButton);

    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    resolveConfirm(false);
    await waitFor(() => expect(screen.queryByText('Tasks Page')).toBeNull());
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect((screen.getByTestId('plaintext-editor') as HTMLTextAreaElement).value).toBe('# ALPHA PENDING CONFIRM');
  });

  it('asks before history back discards unsaved edits', async () => {
    const { router } = renderWithRouter(['/cc-agent', '/skillhub/detail']);
    await editDraft('# ALPHA BEFORE BACK');

    await act(async () => { await router.navigate(-1); });
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(router.state.location.pathname).toBe('/skillhub/detail');
    expect(draftText()).toBe('# ALPHA BEFORE BACK');
  });

  it('shares one confirmation between the page back button and a sidebar navigation', async () => {
    const { router } = renderWithRouter();
    await editDraft('# ALPHA TWO WAYS OUT');

    const dialog = pendingConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.back.exitEdit' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => {
      expect([...router.state.blockers.values()].some((item) => item.state === 'blocked')).toBe(true);
    });
    expect(confirmMock).toHaveBeenCalledTimes(1);

    await act(async () => { dialog.resolve(false); });
    await waitFor(() => {
      expect([...router.state.blockers.values()].every((item) => item.state === 'unblocked')).toBe(true);
    });
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(router.state.location.pathname).toBe('/skillhub/detail');
    expect(draftText()).toBe('# ALPHA TWO WAYS OUT');
  });

  it('does not block navigation after the account has switched or signed out', async () => {
    const first = renderWithRouter();
    await editDraft('# ALPHA BEFORE SWITCH');
    await act(async () => { setDataOwnerGeneration('owner-b', 2); });
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    expect(await screen.findByText('Tasks Page')).toBeTruthy();

    first.unmount();
    setDataOwnerGeneration('owner-a', 3);
    renderWithRouter();
    await editDraft('# ALPHA BEFORE LOGOUT');
    await act(async () => { setDataOwnerGeneration(null, 4); });
    fireEvent.click(screen.getByRole('button', { name: 'Go Login' }));
    expect(await screen.findByText('Login Page')).toBeTruthy();
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('drops the pending navigation when the account changes and keeps the draft after a rollback', async () => {
    const { router } = renderWithRouter();
    await editDraft('# ALPHA PENDING DIALOG SWITCH');

    const dialog = pendingConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));

    await act(async () => { setDataOwnerGeneration(null, 2); });
    expect(dialog.aborted()).toBe(true);
    await waitFor(() => {
      expect([...router.state.blockers.values()].every((item) => item.state === 'unblocked')).toBe(true);
    });
    expect(router.state.location.pathname).toBe('/skillhub/detail');

    await act(async () => { setDataOwnerGeneration('owner-a', 1); });
    expect(draftText()).toBe('# ALPHA PENDING DIALOG SWITCH');
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('Tasks Page')).toBeNull();
  });

  it('still asks after the same account refreshes its session', async () => {
    renderWithRouter();
    await editDraft('# ALPHA SAME ACCOUNT');

    await act(async () => { setDataOwnerGeneration('owner-a', 2); });
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Tasks Page')).toBeNull();
    expect(draftText()).toBe('# ALPHA SAME ACCOUNT');
  });

  it('closes the pending confirmation when the page is unmounted', async () => {
    const view = renderWithRouter();
    await editDraft('# ALPHA UNMOUNTED');

    const dialog = pendingConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.back.exitEdit' }));
    expect(confirmMock).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(dialog.aborted()).toBe(true);
  });

  it('keeps the draft and still asks before leaving after a save fails', async () => {
    window.electronAPI.skillhub.writeFile = vi.fn().mockResolvedValue({ success: false, error: 'disk full' });
    renderWithRouter();
    await editDraft('# ALPHA SAVE FAILED');

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    expect(await screen.findByText('skillhub.detail.saveFailedBanner')).toBeTruthy();
    expect(draftText()).toBe('# ALPHA SAVE FAILED');

    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Tasks Page')).toBeNull();
    expect(draftText()).toBe('# ALPHA SAVE FAILED');
  });

  it('still prompts before leaving while a save request is in flight even if text returns to initial value', async () => {
    let resolveWrite!: (res: { success: boolean }) => void;
    const writeFile = vi.fn().mockImplementation(
      () => new Promise<{ success: boolean }>((resolve) => { resolveWrite = resolve; }),
    );
    window.electronAPI.skillhub.writeFile = writeFile;

    renderWithRouter();

    expect(await screen.findByText('# ALPHA SKILL MD')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.edit' }));
    const editor = (await screen.findByTestId('plaintext-editor')) as HTMLTextAreaElement;
    fireEvent.change(editor, { target: { value: '# ALPHA SAVING' } });

    fireEvent.click(screen.getByRole('button', { name: 'skillhub.detail.save' }));
    await waitFor(() => expect(writeFile).toHaveBeenCalledTimes(1));

    fireEvent.change(editor, { target: { value: '# ALPHA SKILL MD' } });

    confirmMock.mockResolvedValueOnce(false);
    fireEvent.click(screen.getByRole('button', { name: 'Sidebar Tasks' }));
    await waitFor(() => expect(confirmMock).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('Tasks Page')).toBeNull();

    await act(async () => { resolveWrite({ success: true }); });
    expect(screen.queryByText('Tasks Page')).toBeNull();
  });
});
