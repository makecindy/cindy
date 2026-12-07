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

function renderLayout(
  hostId: string,
  initialPath = taskPath,
  previousPath?: string,
  workerPanel?: { primary: string; secondary?: string; pinned?: boolean },
) {
  const draft = (
    <div
      data-orca-worker-lead={workerPanel ? 'task-first' : undefined}
      data-orca-worker-primary={workerPanel?.primary}
      data-orca-worker-secondary={workerPanel?.secondary}
      data-orca-worker-secondary-pinned={workerPanel?.pinned || undefined}
    >
      <button
        type="button"
        data-preview-annotation-unsaved="true"
        data-preview-ancestor-hosts={JSON.stringify([hostId])}
      >
        Image draft
      </button>
    </div>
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
        { path: '/bots/:botId/session/:sessionId', element: draft },
        { path: '/bots/remote/:deviceId/:botId/session/:sessionId', element: draft },
        { path: '/bots/groups/:groupId', element: draft },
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

  it.each([
    ['/bots/writer/session/chat-1', '/bots/writer'],
    ['/bots/remote/device-1/writer/session/chat-1', '/bots/remote/device-1/writer'],
  ])('protects the single companion preview at %s on a global route exit', async (route, hostId) => {
    const router = renderLayout(hostId, route);
    const draft = screen.getByRole('button', { name: 'Image draft' });

    await act(() => router.navigate('/cc-agent/scheduled'));

    expect(router.state.location.pathname).toBe(route);
    expect(document.activeElement).toBe(draft);
    draft.removeAttribute('data-preview-annotation-unsaved');
    await act(() => router.navigate('/cc-agent/scheduled'));
    expect(router.state.location.pathname).toBe('/cc-agent/scheduled');
  });

  it('protects the single group preview when the same route switches conversation kind', async () => {
    const route = '/bots/groups/group-1';
    const router = renderLayout(route, route);

    await act(() => router.navigate(route + '?conversationKind=direct'));

    expect(router.state.location.search).toBe('');
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Image draft' }));
  });
});

describe('Worker route annotation protection', () => {
  const primaryHost = JSON.stringify(['orca-worker-preview', 'task-first', 'primary']);
  const secondaryHost = JSON.stringify(['orca-worker-preview', 'task-first', 'secondary']);
  const workerJump = (sessionId: string) => ({
    searchJump: { kind: 'conversation-search', sessionId, messageId: 'm1', messageClientId: 'm1' },
  });

  it.each([
    [taskPath + '?worker=worker-b', workerJump('worker-b')],
    [taskPath, workerJump('worker-b')],
    [taskPath, { orcaWorkersReveal: { leadSessionId: 'task-first', focusWorkerSessionId: 'worker-b' } }],
  ])('blocks %s before a message jump or focus hint can replace the dirty Worker', async (route, state) => {
    const router = renderLayout(primaryHost, taskPath, undefined, { primary: 'worker-a' });
    const draft = screen.getByRole('button', { name: 'Image draft' });
    const location = router.state.location;

    await act(() => router.navigate(route, { state }));

    expect(router.state.location).toBe(location);
    expect(document.activeElement).toBe(draft);
    draft.removeAttribute('data-preview-annotation-unsaved');
    await act(() => router.navigate(route, { state }));
    expect(router.state.location.state).toEqual(state);
  });

  it('allows a message jump to the Worker that is already mounted after its URL hint was consumed', async () => {
    const router = renderLayout(primaryHost, taskPath, undefined, { primary: 'worker-a' });
    const draft = screen.getByRole('button', { name: 'Image draft' });

    await act(() => router.navigate(taskPath + '?worker=worker-a', { state: workerJump('worker-a') }));

    expect(router.state.location.search).toBe('?worker=worker-a');
    expect(screen.getByRole('button', { name: 'Image draft' })).toBe(draft);
    expect(document.activeElement).not.toBe(draft);
  });

  it.each([
    ['worker-b', true, false],
    ['worker-c', true, true],
    ['worker-b', false, true],
  ])('guards only a secondary Worker that the jump to %s would replace (pinned: %s)', async (target, pinned, blocked) => {
    const router = renderLayout(secondaryHost, taskPath, undefined, {
      primary: 'worker-a', secondary: 'worker-c', pinned,
    });
    const draft = screen.getByRole('button', { name: 'Image draft' });

    await act(() => router.navigate(taskPath + '?worker=' + target, { state: workerJump(target) }));

    expect(router.state.location.search).toBe(blocked ? '' : '?worker=' + target);
    expect(document.activeElement === draft).toBe(blocked);
  });
});
