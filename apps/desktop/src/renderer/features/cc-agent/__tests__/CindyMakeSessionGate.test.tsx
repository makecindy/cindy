// @vitest-environment jsdom
import { act, cleanup, render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate, useParams } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CindyMakeSessionGate } from '../CindyMakeSessionGate';
import { SessionRouteOriginGate } from '../SessionRouteOriginGate';
import { sideChatTaskRoute } from '../../right-sidebar/plugins/side-chat/state';
import { __resetStickySessionOriginForTest } from '../../device-link/stickySessionOrigin';
import { StrictMode, useEffect } from 'react';
import { useViewedSessionSource } from '@/lib/sessionAttentionStore';

vi.mock('@/lib/sessionService', async (original) => ({
  ...await original<typeof import('@/lib/sessionService')>(),
  resolveReferences: async ([sessionId]: string[]) => [{ sessionId, state: 'missing' }],
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const state = vi.hoisted(() => ({
  remote: [] as Array<{ id: string; source: string; model?: string; workingDir?: string }>,
  localPreviewId: null as string | null,
  localSource: undefined as string | null | undefined,
  getSession: vi.fn(),
  previewId: null as string | null,
  localListeners: new Set<() => void>(),
  origins: new Map<string, string>(),
  readCurrent: true,
}));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  getSessionDeviceId: (id: string) => state.origins.get(id),
  remoteProjectsStore: {
  subscribe: () => () => {}, getMergedRemoteSessions: () => state.remote,
  getCreationPreview: (id: string) => id === state.previewId ? {} : undefined,
  getSessionDeviceId: (id: string) => state.origins.get(id),
  pinSessionOrigin: (device: string, id: string) => { state.origins.set(id, device); },
  getDeviceSessions: () => state.remote,
  getDeviceName: () => 'Host',
  addSessionDetail: (_device: string, row: (typeof state.remote)[number]) => { state.remote = [row]; },
  captureSessionRead: () => Object.assign(() => state.readCurrent, { mergeActivity: (value: unknown) => value }),
} }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: {
  subscribe: (listener: () => void) => {
    state.localListeners.add(listener);
    return () => { state.localListeners.delete(listener); };
  },
  getCreationPreview: (id: string) => id === state.localPreviewId ? {} : undefined,
  findById: () => state.localSource !== undefined ? { source: state.localSource } : null,
} }));
vi.mock('@/lib/makerTransport', () => ({ getSessionFor: state.getSession, getSessionOnDevice: state.getSession }));
afterEach(cleanup);
beforeEach(() => {
  state.remote = [];
  state.previewId = null;
  state.localPreviewId = null;
  state.localSource = undefined;
  state.getSession.mockReset().mockResolvedValue(null);
  state.origins.clear();
  __resetStickySessionOriginForTest();
  state.readCurrent = true;
});

it('opens a legacy cached task with null source instead of waiting forever', () => {
  state.localSource = null;
  render(<MemoryRouter><CindyMakeSessionGate sessionId="legacy"><div>Legacy task</div></CindyMakeSessionGate></MemoryRouter>);
  expect(screen.getByText('Legacy task')).toBeTruthy();
  expect(state.getSession).not.toHaveBeenCalled();
});

it('restores each primary page from its own address without mounting the composer', async () => {
  state.getSession.mockImplementation(async (id: string) => ({
    id, title: 'Work', source: 'plugin-page', pluginSession: { instanceId: 'editor', name: 'Editor' },
  }));
  const route = (id: string) => <MemoryRouter><CindyMakeSessionGate sessionId={id}
    renderPage={session => <div>Page {session.id}</div>}>
    <input aria-label="Agent composer" />
  </CindyMakeSessionGate></MemoryRouter>;
  const view = render(route('first'));
  expect(await screen.findByText('Page first')).toBeTruthy();
  view.rerender(route('second'));
  expect(await screen.findByText('Page second')).toBeTruthy();
  expect(screen.queryByText('Page first')).toBeNull();
  expect(screen.queryByRole('textbox', { name: 'Agent composer' })).toBeNull();
});

it.each(['plugin-page', null])('publishes the source of an unlisted address after the detail resolves: %s', async source => {
  let resolveDetail!: (value: unknown) => void;
  state.getSession.mockImplementationOnce(() => new Promise(resolve => { resolveDetail = resolve; }));
  function SidebarProbe() {
    const confirmed = useViewedSessionSource('cold');
    return <div>{confirmed === undefined ? 'Unconfirmed' : confirmed ?? 'Ordinary'}</div>;
  }
  render(<MemoryRouter>
    <SidebarProbe />
    <CindyMakeSessionGate sessionId="cold" renderPage={() => <div>Plugin page</div>}>
      <div>Conversation</div>
    </CindyMakeSessionGate>
  </MemoryRouter>);
  expect(screen.getByText('Unconfirmed')).toBeTruthy();
  await act(async () => resolveDetail({ id: 'cold', title: 'Task', source }));
  expect(screen.getByText(source ?? 'Ordinary')).toBeTruthy();
  expect(screen.getByText(source ? 'Plugin page' : 'Conversation')).toBeTruthy();
  expect(state.getSession).toHaveBeenCalledExactlyOnceWith('cold');
});

it('keeps the same composer from the side-chat preview through snapshot retirement', () => {
  const view = (id: string, snapshotId?: string) => <MemoryRouter>
    <CindyMakeSessionGate sessionId={id} sessionSnapshot={snapshotId ? { id: snapshotId, source: 'side-chat' } : null}>
      <input aria-label="Side chat composer" />
    </CindyMakeSessionGate>
  </MemoryRouter>;
  const ui = render(view('side-chat-pending:1', 'side-chat-pending:1'));
  const composer = screen.getByRole('textbox', { name: 'Side chat composer' });
  ui.rerender(view('child', 'child'));
  expect(screen.getByRole('textbox')).toBe(composer);
  ui.rerender(view('child'));
  expect(screen.getByRole('textbox')).toBe(composer);
  expect(state.getSession).not.toHaveBeenCalled();
});

describe('remote task route origin', () => {
  function mountRoute(route: string, ownsWindowRoute = true, sessionId = 'child') {
    return render(<StrictMode><MemoryRouter initialEntries={[route]}>
      <Routes>
        <Route path="/cc-agent/:sessionId" element={
          <SessionRouteOriginGate sessionId={sessionId} ownsWindowRoute={ownsWindowRoute}>
            <CindyMakeSessionGate sessionId={sessionId}><div>Remote composer</div></CindyMakeSessionGate>
          </SessionRouteOriginGate>
        } />
        <Route path="/cc-agent" element={<div>Task list</div>} />
      </Routes>
    </MemoryRouter></StrictMode>);
  }

  it.each(['local', 'remote'])('opens a %s new task before its host row arrives', async origin => {
    if (origin === 'local') state.localPreviewId = 'child';
    else state.previewId = 'child';
    await act(async () => { mountRoute('/cc-agent/child'); });
    expect(screen.getByText('Remote composer')).toBeTruthy();
    expect(state.getSession).not.toHaveBeenCalled();
  });

  it('does not mount an explicitly local composer on a cached remote origin', async () => {
    state.origins.set('child', 'other');
    await act(async () => { mountRoute('/cc-agent/child?device=local'); });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.queryByText('Remote composer')).toBeNull();
    expect(state.getSession).not.toHaveBeenCalled();
  });

  it('recovers a hidden task from only the URL after losing all renderer origins', async () => {
    const route = sideChatTaskRoute('child', 'host/encoded');
    state.getSession.mockImplementation(async (id: string, device: string) => {
      if (device !== 'host/encoded' || state.origins.has(id)) throw new Error('Local task not found');
      return { id, source: 'side-chat', model: 'model', workingDir: '/host/work' };
    });
    for (let reload = 0; reload < 2; reload++) {
      state.origins.clear();
      state.remote = [];
      const ui = mountRoute(route);
      await act(async () => {});
      expect(screen.getByText('Remote composer')).toBeTruthy();
      expect(state.getSession).toHaveBeenCalledWith('child', 'host/encoded');
      expect(state.remote).toEqual([{ id: 'child', source: 'side-chat', model: 'model', workingDir: '/host/work' }]);
      ui.unmount();
    }
  });

  it.each([null, new Error('offline')])('keeps a failed cold lookup out of the composer: %s', async result => {
    state.getSession.mockImplementation(async () => {
      if (result instanceof Error) throw result;
      return result;
    });
    await act(async () => { mountRoute(sideChatTaskRoute('child', 'host')); });
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(state.origins.has('child')).toBe(false);
    fireEvent.click(screen.getByText('ccAgent.sessionEntry.back'));
    expect(screen.getByText('Task list')).toBeTruthy();
    expect(screen.queryByText('Remote composer')).toBeNull();
  });

  it('does not publish metadata after leaving the remote route', async () => {
    let resolve!: (value: unknown) => void;
    state.getSession.mockReturnValue(new Promise(done => { resolve = done; }));
    const ui = mountRoute(sideChatTaskRoute('child', 'host'));
    ui.unmount();
    await act(async () => resolve({ id: 'child', source: 'side-chat' }));
    expect(state.remote).toEqual([]);
  });

  it('keeps newer pushed metadata when a cold lookup finishes late', async () => {
    let resolve!: (value: unknown) => void;
    state.getSession.mockReturnValue(new Promise(done => { resolve = done; }));
    mountRoute(sideChatTaskRoute('child', 'host'));
    await act(async () => {
      state.readCurrent = false;
      state.remote = [{ id: 'child', source: 'side-chat', model: 'new-model' }];
      resolve({ id: 'child', source: 'side-chat', model: 'old-model' });
    });
    expect(screen.getByText('Remote composer')).toBeTruthy();
    expect(state.remote[0].model).toBe('new-model');
  });

  it('rejects a conflicting route host without reading or changing its known owner', async () => {
    state.origins.set('child', 'real-host');
    await act(async () => { mountRoute(sideChatTaskRoute('child', 'wrong-host')); });
    expect(screen.getByText('ccAgent.sessionEntry.denied')).toBeTruthy();
    expect(state.origins.get('child')).toBe('real-host');
    expect(state.getSession).not.toHaveBeenCalled();
    expect(screen.queryByText('Remote composer')).toBeNull();
  });

  it('keeps children mounted without flashing null when switching to an already-mirrored remote task', async () => {
    state.remote = [{ id: 'child', source: 'desktop', model: 'model', workingDir: '/host/work' }];
    let unmountCount = 0;
    function ChildProbe() {
      useEffect(() => () => { unmountCount += 1; }, []);
      return <div>Preserved shell</div>;
    }
    function RouteGateWrapper() {
      const { sessionId } = useParams<{ sessionId: string }>();
      return (
        <SessionRouteOriginGate sessionId={sessionId} ownsWindowRoute>
          <ChildProbe />
        </SessionRouteOriginGate>
      );
    }
    function Switcher() {
      const navigate = useNavigate();
      return (
        <>
          <button type="button" onClick={() => navigate('/cc-agent/child?device=host')}>
            go-remote
          </button>
          <Routes>
            <Route path="/cc-agent/:sessionId" element={<RouteGateWrapper />} />
          </Routes>
        </>
      );
    }
    const ui = render(
      <MemoryRouter initialEntries={['/cc-agent/local-a']}>
        <Switcher />
      </MemoryRouter>,
    );
    expect(screen.getByText('Preserved shell')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByText('go-remote'));
    });
    expect(screen.getByText('Preserved shell')).toBeTruthy();
    expect(unmountCount).toBe(0);
    expect(state.origins.get('child')).toBe('host');
    ui.unmount();
  });

  it.each([
    { route: sideChatTaskRoute('child'), owns: true, id: 'child' },
    { route: sideChatTaskRoute('child', 'host'), owns: false, id: 'child' },
    { route: sideChatTaskRoute('parent', 'host'), owns: true, id: 'embedded' },
  ])('does not apply a host to local or embedded tasks: $route/$owns/$id', ({ route, owns, id }) => {
    state.localSource = 'desktop';
    mountRoute(route, owns, id);
    expect(screen.getByText('Remote composer')).toBeTruthy();
    expect(state.origins.size).toBe(0);
  });
});

function mount(child: React.ReactNode = <div>Composer</div>) {
  return render(<MemoryRouter initialEntries={['/old-task']}>
    <Routes>
      <Route path="/old-task" element={<CindyMakeSessionGate sessionId="old-task">{child}</CindyMakeSessionGate>} />
      <Route path="/cc-agent" element={<div>Task list</div>} />
    </Routes>
  </MemoryRouter>);
}

describe('old Cindy Make links', () => {
  it.each(['cindy-make', 'cindy-make-merge'])('redirects a mirrored %s task before mounting its composer', (source) => {
    state.remote = [{ id: 'old-task', source }];
    const Composer = vi.fn(() => <div>Composer</div>);
    mount(<Composer />);
    expect(screen.getByText('Task list')).toBeTruthy();
    expect(Composer).not.toHaveBeenCalled();
    expect(state.getSession).not.toHaveBeenCalled();
  });

  it('waits for metadata and redirects a hidden task missing from visible lists', async () => {
    let resolve!: (value: { id: string; source: string }) => void;
    state.getSession.mockReturnValue(new Promise(res => { resolve = res; }));
    const Composer = vi.fn(() => <div>Composer</div>);
    mount(<Composer />);
    expect(Composer).not.toHaveBeenCalled();
    await act(async () => resolve({ id: 'old-task', source: 'cindy-make' }));
    expect(screen.getByText('Task list')).toBeTruthy();
    expect(Composer).not.toHaveBeenCalled();
  });

  it('opens an ordinary cached task without an extra metadata request', () => {
    state.localSource = 'desktop';
    mount();
    expect(screen.getByText('Composer')).toBeTruthy();
    expect(state.getSession).not.toHaveBeenCalled();
  });

  it('keeps an open task mounted while it briefly leaves the cached list', () => {
    state.localSource = 'desktop';
    let mounts = 0;
    function Composer() {
      useEffect(() => { mounts += 1; }, []);
      return <div>Composer</div>;
    }
    mount(<Composer />);
    expect(mounts).toBe(1);
    act(() => {
      state.localSource = undefined;
      for (const listener of state.localListeners) listener();
    });
    expect(screen.getByText('Composer')).toBeTruthy();
    act(() => {
      state.localSource = 'desktop';
      for (const listener of state.localListeners) listener();
    });
    expect(screen.getByText('Composer')).toBeTruthy();
    expect(mounts).toBe(1);
    expect(state.getSession).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'a rejected lookup', getSession: () => Promise.reject(new Error('offline')) },
    { label: 'a missing row', getSession: () => Promise.resolve(null) },
    { label: 'a mismatched row', getSession: () => Promise.resolve({ id: 'another-task', source: 'desktop' }) },
  ])('keeps the subtree unmounted after $label', async ({ getSession }) => {
    state.getSession.mockImplementation(getSession);
    const Composer = vi.fn(() => <div>Composer</div>);
    await act(async () => { mount(<Composer />); });
    expect(Composer).not.toHaveBeenCalled();
    expect(screen.queryByText('Task list')).toBeNull();
    expect(screen.getByRole('alert')).toBeTruthy();
    fireEvent.click(screen.getByText('ccAgent.sessionEntry.back'));
    expect(screen.getByText('Task list')).toBeTruthy();
  });

  it.each([undefined, null, 'desktop'])('opens matching ordinary metadata with source %s', async (source) => {
    state.getSession.mockResolvedValue({ id: 'old-task', source });
    await act(async () => { mount(); });
    expect(screen.getByText('Composer')).toBeTruthy();
  });

  it.each(['desktop', 'cindy-make', 'cindy-make-merge'])('recovers from a failed lookup when the mirror confirms %s', async (source) => {
    state.getSession.mockRejectedValue(new Error('offline'));
    const Composer = vi.fn(() => <div>Composer</div>);
    await act(async () => { mount(<Composer />); });
    expect(Composer).not.toHaveBeenCalled();
    act(() => {
      state.localSource = source;
      for (const listener of state.localListeners) listener();
    });
    if (source === 'desktop') {
      expect(screen.getByText('Composer')).toBeTruthy();
    } else {
      expect(screen.getByText('Task list')).toBeTruthy();
      expect(Composer).not.toHaveBeenCalled();
    }
  });
});
