// @vitest-environment jsdom

import { act, cleanup, render, screen } from '@testing-library/react';
import { transferableAbortController } from 'node:util';
import type { ReactNode } from 'react';
import { createMemoryRouter, MemoryRouter, Route, RouterProvider, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CCAgentFeatureLayout } from '../CCAgentFeatureLayout';
import { getSplitPanes, splitGroupStore } from '../splitGroupStore';

const mockLayout = vi.hoisted(() => ({ renderOutlet: true, registerSidebar: vi.fn() }));

vi.mock('../SplitGroup', () => ({
  SplitGroup: ({ activeSessionId, children }: { activeSessionId?: string; children: ReactNode }) => (
    <div data-testid="split-group" data-active-session-id={activeSessionId}>
      {mockLayout.renderOutlet ? children : null}
    </div>
  ),
}));

vi.mock('../useRegisterCCAgentSidebar', () => ({
  useRegisterCCAgentSidebar: () => mockLayout.registerSidebar(),
}));
const routers: ReturnType<typeof createMemoryRouter>[] = [];
const taskPath = '/cc-agent/task-first';

function renderLayout(hostId: string, initialPath = taskPath, previousPath?: string) {
  const draft = (
    <button
      type="button"
      data-preview-annotation-unsaved="true"
      data-preview-ancestor-hosts={JSON.stringify([hostId])}
    >
      Image draft
    </button>
  );
  const otherView = <div>Other view</div>;
  const router = createMemoryRouter([
    {
      element: <CCAgentFeatureLayout />,
      children: [
        { path: '/cc-agent/new', element: otherView },
        { path: '/cc-agent/scheduled', element: otherView },
        { path: '/cc-agent/:sessionId', element: draft },
        { path: '/cc-agent/files/:sessionId', element: draft },
      ],
    },
    { path: '*', element: otherView },
  ], {
    initialEntries: previousPath ? [previousPath, initialPath] : [initialPath],
  });
  routers.push(router);
  render(<RouterProvider router={router} />);
  return router;
}

function addSecondPane() {
  splitGroupStore.addSession('task-second', 'task-first', 'right');
  const pane = getSplitPanes(splitGroupStore.getSnapshot().root).find(
    (candidate) => candidate.sessionId === 'task-second',
  );
  if (!pane) throw new Error('Expected a second split pane');
  return pane.key;
}

beforeEach(() => {
  mockLayout.renderOutlet = true;
  mockLayout.registerSidebar.mockClear();
  const native = transferableAbortController();
  vi.stubGlobal('AbortController', native.constructor);
  vi.stubGlobal('AbortSignal', native.signal.constructor);
});

afterEach(() => {
  cleanup();
  for (const router of routers.splice(0)) router.dispose();
  splitGroupStore.clear();
  splitGroupStore.__resetForTest();
  vi.unstubAllGlobals();
});

describe('CCAgentFeatureLayout', () => {
  it('持久分屏不渲染子 Outlet 时仍先注册任务侧栏', () => {
    localStorage.clear();
    mockLayout.renderOutlet = false;
    render(
      <MemoryRouter initialEntries={['/cc-agent/session-a']}>
        <Routes>
          <Route path="/cc-agent" element={<CCAgentFeatureLayout />}>
            <Route path=":sessionId" element={<div data-testid="session-outlet" />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );

    expect(mockLayout.registerSidebar).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('split-group').dataset.activeSessionId).toBe('session-a');
    expect(screen.queryByTestId('session-outlet')).toBeNull();
  });
});

describe('task route annotation protection', () => {
  it.each(['/cc-agent/scheduled', '/cc-agent/new', '/settings?tab=billing', '/apps/tool'])(
    'keeps the current task mounted on direct navigation to %s until its image draft is cleared',
    async (destination) => {
      const router = renderLayout('task-first');
      const draft = screen.getByRole('button', { name: 'Image draft' });

      await act(() => router.navigate(destination));

      expect(router.state.location.pathname).toBe(taskPath);
      expect(document.activeElement).toBe(draft);

      draft.removeAttribute('data-preview-annotation-unsaved');
      await act(() => router.navigate(destination));

      expect(router.state.location.pathname + router.state.location.search).toBe(destination);
    },
  );

  it.each(['/cc-agent/new', '/cc-agent/scheduled', '/cc-agent/files/task-first', '/plugins'])(
    'blocks exit to %s for a draft in the unfocused split pane',
    async (destination) => {
      const router = renderLayout(addSecondPane());
      const draft = screen.getByRole('button', { name: 'Image draft' });

      await act(() => router.navigate(destination));

      expect(router.state.location.pathname).toBe(taskPath);
      expect(document.activeElement).toBe(draft);
    },
  );

  it('allows focusing another split pane without unmounting the draft', async () => {
    const router = renderLayout(addSecondPane());
    const draft = screen.getByRole('button', { name: 'Image draft' });

    await act(() => router.navigate('/cc-agent/task-second'));

    expect(router.state.location.pathname).toBe('/cc-agent/task-second');
    expect(screen.getByRole('button', { name: 'Image draft' })).toBe(draft);
    expect(document.activeElement).not.toBe(draft);
  });

  it('guards the document owner on navigation to an existing split pane', async () => {
    addSecondPane();
    const documentPath = '/cc-agent/files/document-task';
    const router = renderLayout('document-task', documentPath);
    const draft = screen.getByRole('button', { name: 'Image draft' });

    await act(() => router.navigate('/cc-agent/task-second'));

    expect(router.state.location.pathname).toBe(documentPath);
    expect(document.activeElement).toBe(draft);
  });

  it('allows navigation with an unrelated preview draft', async () => {
    const router = renderLayout('unrelated-host');

    await act(() => router.navigate('/cc-agent/scheduled'));

    expect(router.state.location.pathname).toBe('/cc-agent/scheduled');
  });

  it('guards Back navigation away from a dirty task', async () => {
    const router = renderLayout('task-first', taskPath, '/plugins');
    const draft = screen.getByRole('button', { name: 'Image draft' });

    await act(() => router.navigate(-1));

    expect(router.state.location.pathname).toBe(taskPath);
    expect(document.activeElement).toBe(draft);
  });
});
