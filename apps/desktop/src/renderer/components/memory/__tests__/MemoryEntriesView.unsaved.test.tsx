// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { transferableAbortController } from 'node:util';
import { useEffect, useRef, type MutableRefObject } from 'react';
import { act } from 'react';
import {
  Link,
  MemoryRouter,
  Outlet,
  RouterProvider,
  createMemoryRouter,
  useBlocker,
  useLocation,
  useNavigate,
} from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createIpcError } from '../../../../shared/ipc-errors';
import { BOT_MEMORY_CHANGED, type BotMemoryDetail, type BotMemorySummary } from '../../../../shared/botMemory';
import type { MakerMemoryTaskLocation } from '../../../../shared/makerMemoryEntries';
import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MemoryEntriesPanel } from '@/components/settings/MemoryEntriesPanel';
import { MemoryEntryInspectorProvider, useMemoryEntryInspector } from '../MemoryEntryInspectorDialog';

const translate = (key: string, opts?: Record<string, unknown>) =>
  opts ? `${key}:${JSON.stringify(opts)}` : key;

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate, i18n: { language: 'en' } }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));
vi.mock('@/components/chat/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: { content: string }) => <div data-testid="markdown">{content}</div>,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock('@/components/ui/toast', () => ({
  toast: { success: mocks.toastSuccess, error: mocks.toastError },
}));
vi.mock('@/hooks/useMemorySettings', () => ({ useMemorySettings: () => ({ makerEnabled: true }) }));

const summary: BotMemorySummary = {
  filename: 'feedback_verify.md',
  type: 'feedback',
  title: 'Verify first',
  preview: 'Check facts.',
  updatedAt: '2026-09-17T05:01:04.387Z',
};
const detail: BotMemoryDetail = {
  filename: 'feedback_verify.md',
  type: 'feedback',
  title: 'Verify first',
  body: 'Check facts before answering.',
  updatedAt: '2026-09-17T05:01:04.387Z',
};

function makeApi() {
  let stored: BotMemoryDetail = { ...detail };
  const api = {
    scopes: vi.fn(async (_task?: MakerMemoryTaskLocation) => ({
      scopes: [{ scopeKey: '/repo', kind: 'project' as const, count: 1, name: 'repo', path: '/repo' }],
      taskScopeKey: '/repo',
    })),
    list: vi.fn(async () => [summary]),
    read: vi.fn(async (_scopeKey?: string, _filename?: string) => ({ ...stored })),
    update: vi.fn(async (input: { filename: string; title: string; body: string; expectedUpdatedAt: string }) => {
      stored = { ...stored, title: input.title, body: input.body, updatedAt: '2026-09-23T10:00:00.000Z' };
      return { ...stored };
    }),
    delete: vi.fn(async () => undefined),
    setStored(next: BotMemoryDetail) {
      stored = { ...next };
    },
  };
  return api;
}

type Api = ReturnType<typeof makeApi>;

function installApi(api: Api) {
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { memoryEntries: api },
  };
}

async function flush() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

async function openDetailAndEdit(api: Api) {
  const button = await screen.findByRole('button', { name: /Verify first/ });
  await act(async () => button.click());
  await waitFor(() => expect(api.read).toHaveBeenCalled());
  const edit = await screen.findByRole('button', { name: 'bots.memory.edit' });
  await act(async () => edit.click());
  await screen.findByRole('textbox', { name: 'bots.memory.bodyLabel' });
}

async function editBody(text: string) {
  const body = screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement;
  await act(async () => {
    fireEvent.change(body, { target: { value: text } });
  });
  return body;
}

function PanelHarness({ panelRef }: { panelRef?: MutableRefObject<{ backRef: MutableRefObject<(() => Promise<boolean>) | null>; leaveRef: MutableRefObject<(() => Promise<boolean>) | null> } | null> }) {
  const backRef = { current: null } as MutableRefObject<(() => Promise<boolean>) | null>;
  const leaveRef = { current: null } as MutableRefObject<(() => Promise<boolean>) | null>;
  if (panelRef) panelRef.current = { backRef, leaveRef };
  return (
    <MemoryEntriesPanel
      initialTask={{ workingDir: '/repo' }}
      onBack={vi.fn()}
      backRef={backRef}
      leaveRef={leaveRef}
    />
  );
}

function SettingsLeaveHarness() {
  const backRef = useRef<(() => Promise<boolean>) | null>(null);
  const leaveRef = useRef<(() => Promise<boolean>) | null>(null);
  const navigate = useNavigate();
  return (
    <>
      <button
        type="button"
        onClick={() => {
          void (async () => {
            const leave = leaveRef.current;
            if (leave && !(await leave())) return;
            navigate('/other');
          })();
        }}
      >
        leave settings
      </button>
      <MemoryEntriesPanel
        initialTask={{ workingDir: '/repo' }}
        onBack={vi.fn()}
        backRef={backRef}
        leaveRef={leaveRef}
      />
    </>
  );
}

function ShortcutNavigate({ comboKey, to }: { comboKey: string; to: string }) {
  const navigate = useNavigate();
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.ctrlKey && event.key === comboKey) {
        event.preventDefault();
        navigate(to);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [comboKey, navigate, to]);
  return null;
}

function RouteProbe() {
  const location = useLocation();
  return <output data-testid="route">{location.pathname}</output>;
}

function renderRouter({
  initialEntry,
  comboKey,
  to,
  children,
}: {
  initialEntry: string;
  comboKey?: string;
  to?: string;
  children: Parameters<typeof createMemoryRouter>[0];
}) {
  const router = createMemoryRouter([
    {
      element: (
        <>
          {comboKey && to ? <ShortcutNavigate comboKey={comboKey} to={to} /> : null}
          <Outlet />
          <RouteProbe />
        </>
      ),
      children,
    },
  ], { initialEntries: [initialEntry] });
  render(<RouterProvider router={router} />);
  return router;
}

function InspectorOpenButton({ label = 'open memory', attr = 'first' }: { label?: string; attr?: string }) {
  const inspector = useMemoryEntryInspector();
  return (
    <button
      type="button"
      data-open-memory={attr}
      onClick={() => inspector?.open({
        scope: 'project',
        task: { workingDir: '/repo' },
        filename: 'feedback_verify.md',
        title: 'Verify first',
      })}
    >
      {label}
    </button>
  );
}

function InspectorButtons() {
  const inspector = useMemoryEntryInspector();
  return (
    <button type="button" data-open-memory="other" onClick={() => inspector?.open({ scope: 'project', task: { workingDir: '/repo' }, filename: 'user_other.md', title: 'Other memory' })}>open other</button>
  );
}

function InspectorTask({ taskId }: { taskId: string }) {
  return (
    <MemoryEntryInspectorProvider key={taskId}>
      <InspectorOpenButton />
      <Link to={`/task/${taskId === '1' ? '2' : '1'}`}>toggle task</Link>
    </MemoryEntryInspectorProvider>
  );
}

async function openInspectorAndEdit(api: Api, label = 'open memory') {
  await act(async () => {
    screen.getByRole('button', { name: label }).click();
  });
  await waitFor(() => expect(api.read).toHaveBeenCalled());
  const dialog = document.querySelector('[data-memory-entry-inspector]')!;
  const edit = [...dialog.querySelectorAll('button')].find((button) => button.textContent?.includes('bots.memory.edit')) as HTMLButtonElement;
  await act(async () => edit.click());
  await screen.findByRole('textbox', { name: 'bots.memory.bodyLabel' });
}

function PageBlockerProbe() {
  const blocker = useBlocker(({ currentLocation, nextLocation }) =>
    currentLocation.pathname !== nextLocation.pathname);
  return (
    <div>
      <Link to="/task/2">guarded link</Link>
      {blocker.state === 'blocked' ? (
        <button type="button" onClick={() => blocker.proceed()}>proceed guarded</button>
      ) : null}
    </div>
  );
}

const nativeAbortController = transferableAbortController();

beforeEach(() => {
  vi.stubGlobal('AbortController', nativeAbortController.constructor);
  vi.stubGlobal('AbortSignal', nativeAbortController.signal.constructor);
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.toastSuccess.mockReset();
  mocks.toastError.mockReset();
  __testing.reset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  __testing.reset();
});

describe('memory editing unsaved changes', () => {
  it('saves an unsaved edit in the background when a shortcut switches tasks (inspector dialog)', async () => {
    const api = makeApi();
    installApi(api);
    renderRouter({
      initialEntry: '/task/1',
      comboKey: '1',
      to: '/task/2',
      children: [
        { path: '/task/1', element: <InspectorTask taskId="1" /> },
        { path: '/task/2', element: <InspectorTask taskId="2" /> },
      ],
    });
    await openInspectorAndEdit(api);
    await editBody('Draft after shortcut switch');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '1', ctrlKey: true, bubbles: true }));
    });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'Draft after shortcut switch' }));
    expect(screen.getByTestId('route').textContent).toBe('/task/2');

    await act(async () => {
      screen.getByText('toggle task').click();
    });
    await flush();
    expect(screen.getByTestId('route').textContent).toBe('/task/1');

    await openInspectorAndEdit(api);
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe('Draft after shortcut switch');
    expect(screen.queryByText('bots.memory.draftRestored')).toBeNull();
  });

  it('saves an unsaved edit in the background when switching to another page (settings memory panel)', async () => {
    const api = makeApi();
    installApi(api);
    renderRouter({
      initialEntry: '/settings',
      comboKey: '2',
      to: '/other',
      children: [
        { path: '/settings', element: <PanelHarness /> },
        { path: '/other', element: <Link to="/settings">back to settings</Link> },
      ],
    });
    await openDetailAndEdit(api);
    await editBody('Draft after page switch');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true }));
    });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'Draft after page switch' }));
    expect(screen.getByTestId('route').textContent).toBe('/other');

    await act(async () => {
      screen.getByText('back to settings').click();
    });
    await flush();
    expect(screen.getByTestId('route').textContent).toBe('/settings');

    await openDetailAndEdit(api);
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe('Draft after page switch');
    expect(screen.queryByText('bots.memory.draftRestored')).toBeNull();
  });

  it('restores the draft and shows the restored banner after a background save fails, then clears both after saving', async () => {
    const api = makeApi();
    api.update.mockRejectedValueOnce(new Error('offline'));
    installApi(api);
    renderRouter({
      initialEntry: '/settings',
      comboKey: '2',
      to: '/other',
      children: [
        { path: '/settings', element: <PanelHarness /> },
        { path: '/other', element: <Link to="/settings">back to settings</Link> },
      ],
    });
    await openDetailAndEdit(api);
    await editBody('Draft survives a failed background save');

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true }));
    });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    await flush();

    await act(async () => {
      screen.getByText('back to settings').click();
    });
    await flush();
    await openDetailAndEdit(api);
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe('Draft survives a failed background save');
    expect(screen.getByText('bots.memory.draftRestored')).toBeTruthy();

    await act(async () => {
      screen.getByRole('button', { name: 'bots.memory.done' }).click();
    });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(2));
    await flush();
    expect(screen.queryByText('bots.memory.draftRestored')).toBeNull();
    expect(screen.getByTestId('markdown').textContent).toBe('Draft survives a failed background save');
  });

  it('restores a draft whose base version is stale and opens the conflict prompt', async () => {
    const api = makeApi();
    api.update.mockRejectedValueOnce(new Error('offline'));
    installApi(api);
    renderRouter({
      initialEntry: '/settings',
      comboKey: '2',
      to: '/other',
      children: [
        { path: '/settings', element: <PanelHarness /> },
        { path: '/other', element: <Link to="/settings">back to settings</Link> },
      ],
    });
    await openDetailAndEdit(api);
    await editBody('Draft from old base');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true }));
    });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    await flush();

    api.setStored({ ...detail, body: 'Server newer body', updatedAt: '2026-09-24T00:00:00.000Z' });
    await act(async () => {
      screen.getByText('back to settings').click();
    });
    await flush();
    await openDetailAndEdit(api);
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe('Draft from old base');
    expect(screen.getByText('bots.memory.draftRestored')).toBeTruthy();
    expect(screen.getByText('settings.memory.entries.changed')).toBeTruthy();
    expect(screen.getByText('Server newer body')).toBeTruthy();

    await act(async () => {
      screen.getByRole('button', { name: 'bots.memory.keepMine' }).click();
    });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(2));
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({
      body: 'Draft from old base',
      expectedUpdatedAt: '2026-09-24T00:00:00.000Z',
    }));
    await flush();
    expect(screen.queryByText('bots.memory.draftRestored')).toBeNull();
    expect(screen.queryByText('settings.memory.entries.changed')).toBeNull();
  });

  it('deletes a restored draft when it is edited back to the saved content and the editor unmounts', async () => {
    const api = makeApi();
    api.update.mockRejectedValueOnce(new Error('offline'));
    installApi(api);
    renderRouter({
      initialEntry: '/settings',
      comboKey: '2',
      to: '/other',
      children: [
        { path: '/settings', element: <PanelHarness /> },
        { path: '/other', element: <Link to="/settings">back to settings</Link> },
      ],
    });
    await openDetailAndEdit(api);
    await editBody('Draft that will be reverted');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true }));
    });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    await flush();

    await act(async () => {
      screen.getByText('back to settings').click();
    });
    await flush();
    await openDetailAndEdit(api);
    expect(screen.getByText('bots.memory.draftRestored')).toBeTruthy();
    await editBody(detail.body);

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '2', ctrlKey: true, bubbles: true }));
    });
    await flush();
    expect(api.update).toHaveBeenCalledTimes(1);

    await act(async () => {
      screen.getByText('back to settings').click();
    });
    await flush();
    await openDetailAndEdit(api);
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe(detail.body);
    expect(screen.queryByText('bots.memory.draftRestored')).toBeNull();
  });

  it('saves the current edit before switching to another memory', async () => {
    const api = makeApi();
    installApi(api);
    const other: BotMemoryDetail = {
      ...detail,
      filename: 'user_other.md',
      title: 'Other memory',
      body: 'Other body.',
    };
    const readDefault = api.read.getMockImplementation()!;
    api.read.mockImplementation(async (_scopeKey?: string, filename?: string) =>
      filename === 'user_other.md' ? { ...other } : readDefault(_scopeKey, filename),
    );
    render(
      <MemoryRouter initialEntries={['/task/1']}>
        <MemoryEntryInspectorProvider>
          <InspectorOpenButton label="open first" />
          <InspectorButtons />
        </MemoryEntryInspectorProvider>
      </MemoryRouter>,
    );
    await openInspectorAndEdit(api, 'open first');
    await editBody('Draft for first memory');
    await act(async () => {
      (document.querySelector('[data-open-memory="other"]') as HTMLButtonElement).click();
    });
    await waitFor(() => expect(api.read).toHaveBeenLastCalledWith('/repo', 'user_other.md'));
    const dialog = document.querySelector('[data-memory-entry-inspector]')!;
    await act(async () => {
      const edit = [...dialog.querySelectorAll('button')].find((button) => button.textContent?.includes('bots.memory.edit')) as HTMLButtonElement;
      edit.click();
    });
    await screen.findByRole('textbox', { name: 'bots.memory.bodyLabel' });
    await act(async () => {
      (document.querySelector('[data-open-memory="first"]') as HTMLButtonElement).click();
    });
    await waitFor(() => expect(api.read).toHaveBeenLastCalledWith('/repo', 'feedback_verify.md'));
    const dialogAgain = document.querySelector('[data-memory-entry-inspector]')!;
    await act(async () => {
      const edit = [...dialogAgain.querySelectorAll('button')].find((button) => button.textContent?.includes('bots.memory.edit')) as HTMLButtonElement;
      edit.click();
    });
    expect((await screen.findByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe('Draft for first memory');
  });

  it('warns on close, keeps the draft on cancel, and clears it only on explicit discard', async () => {
    const api = makeApi();
    installApi(api);
    const refs = { current: null as null | { backRef: MutableRefObject<(() => Promise<boolean>) | null>; leaveRef: MutableRefObject<(() => Promise<boolean>) | null> } };
    const view = render(<PanelHarness panelRef={refs} />);
    await openDetailAndEdit(api);
    await editBody('');
    mocks.confirm.mockResolvedValueOnce(false);
    await act(async () => {
      expect(await refs.current!.leaveRef.current?.()).toBe(false);
    });
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'bots.memory.unsavedTitle' }));
    expect(api.update).not.toHaveBeenCalled();
    await act(async () => view.unmount());

    const second = render(<PanelHarness />);
    await openDetailAndEdit(api);
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe('');
    await act(async () => second.unmount());

    const thirdRefs = { current: null as typeof refs.current };
    const third = render(<PanelHarness panelRef={thirdRefs} />);
    await openDetailAndEdit(api);
    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => {
      expect(await thirdRefs.current!.leaveRef.current?.()).toBe(true);
    });
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'bots.memory.unsavedTitle' }));
    await act(async () => third.unmount());

    render(<PanelHarness />);
    await openDetailAndEdit(api);
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe(detail.body);
  });

  it('does not prompt when nothing changed', async () => {
    const api = makeApi();
    installApi(api);
    const refs = { current: null as null | { backRef: MutableRefObject<(() => Promise<boolean>) | null>; leaveRef: MutableRefObject<(() => Promise<boolean>) | null> } };
    render(<PanelHarness panelRef={refs} />);
    await openDetailAndEdit(api);
    await act(async () => {
      expect(await refs.current!.leaveRef.current?.()).toBe(true);
    });
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(api.update).not.toHaveBeenCalled();
  });

  it('keeps text typed after an in-flight save when leaving', async () => {
    const api = makeApi();
    installApi(api);
    let finishFirst!: (value: BotMemoryDetail) => void;
    const firstSave = new Promise<BotMemoryDetail>((resolve) => { finishFirst = resolve; });
    api.update.mockImplementationOnce(() => firstSave);
    renderRouter({
      initialEntry: '/task/1',
      comboKey: '3',
      to: '/task/2',
      children: [
        { path: '/task/1', element: <InspectorTask taskId="1" /> },
        { path: '/task/2', element: <InspectorTask taskId="2" /> },
      ],
    });
    await openInspectorAndEdit(api);
    await editBody('First edit');
    await act(async () => {
      // real-wait: wait past the 800ms autosave debounce so the first save is in flight before typing again
      await new Promise((resolve) => setTimeout(resolve, 900));
    });
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'First edit' }));

    await editBody('Second edit after save started');
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '3', ctrlKey: true, bubbles: true }));
    });
    await act(async () => {
      finishFirst({ ...detail, body: 'First edit', updatedAt: '2026-09-23T10:00:00.000Z' });
    });
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(2));
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'Second edit after save started' }));
  });

  it('does not write an unsaved draft to the new account when the account changes while editing', async () => {
    const api = makeApi();
    installApi(api);
    setDataOwnerGeneration('owner-a', 1);
    render(<PanelHarness />);
    await openDetailAndEdit(api);
    await editBody('Owner A draft');

    await act(async () => {
      setDataOwnerGeneration('owner-b', 2);
    });
    await waitFor(() => expect(screen.getByRole('button', { name: /Verify first/ })).toBeTruthy());
    await flush();
    expect(api.update).not.toHaveBeenCalled();

    await openDetailAndEdit(api);
    expect((screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value)
      .toBe(detail.body);
    expect(screen.queryByText('bots.memory.draftRestored')).toBeNull();
  });

  it('prompts only once when discarding changes while leaving the settings memory panel', async () => {
    const api = makeApi();
    const latest = { ...detail, body: 'Latest from teammate', updatedAt: '2026-09-24T00:00:00.000Z' };
    api.update.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED));
    installApi(api);
    renderRouter({
      initialEntry: '/settings',
      children: [
        { path: '/settings', element: <SettingsLeaveHarness /> },
        { path: '/other', element: <Link to="/settings">back to settings</Link> },
      ],
    });
    await openDetailAndEdit(api);
    api.read.mockResolvedValue(latest);
    await editBody('My conflicting edit');
    await act(async () => {
      screen.getByRole('button', { name: 'bots.memory.done' }).click();
    });
    await waitFor(() => expect(screen.getByText('settings.memory.entries.changed')).toBeTruthy());

    mocks.confirm.mockClear();
    mocks.confirm.mockResolvedValue(true);
    await act(async () => {
      screen.getByRole('button', { name: 'leave settings' }).click();
    });
    await waitFor(() => expect(screen.getByTestId('route').textContent).toBe('/other'));
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({ title: 'bots.memory.unsavedTitle' }));
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it('resets the conflict state after discarding so leaving does not prompt again', async () => {
    const api = makeApi();
    const latest = { ...detail, body: 'Latest from teammate', updatedAt: '2026-09-24T00:00:00.000Z' };
    api.update.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED));
    installApi(api);
    const refs = { current: null as null | { backRef: MutableRefObject<(() => Promise<boolean>) | null>; leaveRef: MutableRefObject<(() => Promise<boolean>) | null> } };
    render(<PanelHarness panelRef={refs} />);
    await openDetailAndEdit(api);
    api.read.mockResolvedValue(latest);
    await editBody('My conflicting edit');
    await act(async () => {
      screen.getByRole('button', { name: 'bots.memory.done' }).click();
    });
    await waitFor(() => expect(screen.getByText('settings.memory.entries.changed')).toBeTruthy());
    expect((screen.getByRole('button', { name: 'bots.memory.done' }) as HTMLButtonElement).disabled).toBe(true);

    mocks.confirm.mockClear();
    mocks.confirm.mockResolvedValueOnce(true);
    await act(async () => {
      expect(await refs.current!.leaveRef.current?.()).toBe(true);
    });
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('settings.memory.entries.changed')).toBeNull();
    expect((screen.getByRole('button', { name: 'bots.memory.done' }) as HTMLButtonElement).disabled).toBe(false);
    await act(async () => {
      screen.getByRole('button', { name: 'bots.memory.done' }).click();
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'bots.memory.edit' })).toBeTruthy());
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  function renderSettingsRoutes() {
    renderRouter({
      initialEntry: '/settings',
      comboKey: '4',
      to: '/other',
      children: [
        { path: '/settings', element: <PanelHarness /> },
        { path: '/other', element: <Link to="/settings">back to settings</Link> },
      ],
    });
  }
  async function leaveByShortcut() {
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: '4', ctrlKey: true, bubbles: true }));
    });
    await flush();
  }
  async function returnToSettings() {
    await act(async () => {
      screen.getByText('back to settings').click();
    });
    await flush();
  }
  const bodyValue = () =>
    (screen.getByRole('textbox', { name: 'bots.memory.bodyLabel' }) as HTMLTextAreaElement).value;

  it('waits for a pending background save before reopening the same memory', async () => {
    const api = makeApi();
    installApi(api);
    let finishSave!: () => void;
    const gate = new Promise<void>((resolve) => { finishSave = resolve; });
    const update = api.update.getMockImplementation()!;
    api.update.mockImplementationOnce(async (input) => { await gate; return update(input); });
    renderSettingsRoutes();
    await openDetailAndEdit(api);
    await editBody('Saved in the background');
    await leaveByShortcut();
    expect(api.update).toHaveBeenCalledTimes(1);

    await returnToSettings();
    const entry = await screen.findByRole('button', { name: /Verify first/ });
    await act(async () => entry.click());
    await flush();
    expect(screen.queryByRole('button', { name: 'bots.memory.edit' })).toBeNull();

    await act(async () => finishSave());
    const editButton = await screen.findByRole('button', { name: 'bots.memory.edit' });
    await act(async () => editButton.click());
    expect(bodyValue()).toBe('Saved in the background');
    expect(screen.queryByText('bots.memory.draftRestored')).toBeNull();
    expect(screen.queryByText('settings.memory.entries.changed')).toBeNull();
    await editBody('Edited again');
    await act(async () => {
      screen.getByRole('button', { name: 'bots.memory.done' }).click();
    });
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({
      body: 'Edited again', expectedUpdatedAt: '2026-09-23T10:00:00.000Z',
    }));
  });

  it('does not report a conflict with its own earlier save when the last background save fails', async () => {
    const api = makeApi();
    installApi(api);
    let finishSave!: () => void;
    const gate = new Promise<void>((resolve) => { finishSave = resolve; });
    const update = api.update.getMockImplementation()!;
    api.update.mockImplementationOnce(async (input) => { await gate; return update(input); });
    api.update.mockRejectedValueOnce(new Error('offline'));
    renderSettingsRoutes();
    await openDetailAndEdit(api);
    await editBody('First edit');
    await act(async () => {
      screen.getByRole('button', { name: 'bots.memory.done' }).click();
    });
    await editBody('Second edit');
    await leaveByShortcut();
    await act(async () => finishSave());
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(2));

    await returnToSettings();
    await openDetailAndEdit(api);
    expect(bodyValue()).toBe('Second edit');
    expect(screen.getByText('bots.memory.draftRestored')).toBeTruthy();
    expect(screen.queryByText('settings.memory.entries.changed')).toBeNull();
  });

  it('drops the draft when the failed background save had actually been written', async () => {
    const api = makeApi();
    installApi(api);
    const update = api.update.getMockImplementation()!;
    api.update.mockImplementationOnce(async (input) => { await update(input); throw new Error('timed out'); });
    renderSettingsRoutes();
    await openDetailAndEdit(api);
    await editBody('Written before the reply was lost');
    await leaveByShortcut();

    await returnToSettings();
    await openDetailAndEdit(api);
    expect(bodyValue()).toBe('Written before the reply was lost');
    expect(screen.queryByText('bots.memory.draftRestored')).toBeNull();
    expect(screen.queryByText('settings.memory.entries.changed')).toBeNull();
  });

  it('does not write to the new account when the account changes while an earlier save is pending', async () => {
    const api = makeApi();
    installApi(api);
    setDataOwnerGeneration('owner-a', 1);
    let finishSave!: () => void;
    const gate = new Promise<void>((resolve) => { finishSave = resolve; });
    const update = api.update.getMockImplementation()!;
    api.update.mockImplementationOnce(async (input) => { await gate; return update(input); });
    renderSettingsRoutes();
    await openDetailAndEdit(api);
    await editBody('First edit');
    await act(async () => {
      screen.getByRole('button', { name: 'bots.memory.done' }).click();
    });
    await editBody('Second edit');
    await leaveByShortcut();
    await act(async () => {
      setDataOwnerGeneration('owner-b', 2);
    });
    await act(async () => finishSave());
    await flush();
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it('shows the saved text after discarding and keeps edits typed afterwards', async () => {
    const api = makeApi();
    installApi(api);
    api.update.mockRejectedValueOnce(new Error('offline')).mockRejectedValueOnce(new Error('offline'));
    const refs = { current: null as null | { backRef: MutableRefObject<(() => Promise<boolean>) | null>; leaveRef: MutableRefObject<(() => Promise<boolean>) | null> } };
    const view = render(<PanelHarness panelRef={refs} />);
    await openDetailAndEdit(api);
    await editBody('Discard me');
    await act(async () => {
      expect(await refs.current!.leaveRef.current?.()).toBe(true);
    });
    expect(bodyValue()).toBe(detail.body);
    await editBody('Typed after discarding');
    view.unmount();
    await flush();
    expect(api.update).toHaveBeenLastCalledWith(expect.objectContaining({ body: 'Typed after discarding' }));
  });

  it('keeps another page useBlocker working while the memory inspector provider is mounted', async () => {
    renderRouter({
      initialEntry: '/task/1',
      children: [
        {
          path: '/task/1',
          element: (
            <MemoryEntryInspectorProvider>
              <PageBlockerProbe />
            </MemoryEntryInspectorProvider>
          ),
        },
        { path: '/task/2', element: <div>task two</div> },
      ],
    });
    await act(async () => {
      screen.getByText('guarded link').click();
    });
    await flush();
    expect(screen.getByTestId('route').textContent).toBe('/task/1');
    expect(screen.getByRole('button', { name: 'proceed guarded' })).toBeTruthy();
    await act(async () => {
      screen.getByRole('button', { name: 'proceed guarded' }).click();
    });
    await flush();
    expect(screen.getByTestId('route').textContent).toBe('/task/2');
  });

  async function reopenDraft(api: Api) {
    await leaveByShortcut();
    await returnToSettings();
    await openDetailAndEdit(api);
  }

  async function reopenConflictedDraft(api: Api) {
    api.update.mockRejectedValueOnce(createIpcError('PRECONDITION_FAILED', BOT_MEMORY_CHANGED));
    installApi(api);
    renderSettingsRoutes();
    await openDetailAndEdit(api);
    await editBody('Draft from old base');
    api.setStored({ ...detail, body: 'Server newer body', updatedAt: '2026-09-24T00:00:00.000Z' });
    await reopenDraft(api);
    expect(screen.getByText('settings.memory.entries.changed')).toBeTruthy();
  }

  it('keeps a conflicted draft in conflict after leaving again, without writing it', async () => {
    const api = makeApi();
    await reopenConflictedDraft(api);
    for (let round = 0; round < 2; round += 1) {
      await reopenDraft(api);
      expect(bodyValue()).toBe('Draft from old base');
      expect(screen.getByText('settings.memory.entries.changed')).toBeTruthy();
    }
    expect(api.update).toHaveBeenCalledTimes(1);
    expect((await api.read()).body).toBe('Server newer body');
  });

  it('keeps text typed during an unresolved conflict and asks again', async () => {
    const api = makeApi();
    await reopenConflictedDraft(api);
    await editBody('Typed during conflict');
    await reopenDraft(api);
    expect(bodyValue()).toBe('Typed during conflict');
    expect(screen.getByText('settings.memory.entries.changed')).toBeTruthy();
    expect(screen.getByText('Server newer body')).toBeTruthy();
    expect(api.update).toHaveBeenCalledTimes(1);
  });
});
