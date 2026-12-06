// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { MainViewHistoryContext, type MainViewHistory } from '@/contexts/MainViewHistoryContext';
import { useActiveMainView } from '@/hooks/useActiveMainView';
import { CCAgentFeatureLayout } from '../../cc-agent/CCAgentFeatureLayout';
import { BotsFeatureLayout } from '../BotsFeatureLayout';

const mocks = vi.hoisted(() => ({
  profiles: [{ id: 'one', status: 'active' }],
  registerTaskSidebar: vi.fn(),
  settingsDrawerRender: vi.fn(),
  groupSettingsDrawerRender: vi.fn(),
}));
vi.mock('../../cc-agent/SplitGroup', () => ({ SplitGroup: ({ children }: { children: import('react').ReactNode }) => children }));
vi.mock('../botStore', () => ({
  refreshBotProfiles: vi.fn(),
  useBotProfiles: () => mocks.profiles,
}));
vi.mock('../useRemoteBots', () => ({ useRemoteBotSync: vi.fn() }));
vi.mock('../BotSettingsDrawer', () => ({
  BotSettingsDrawer: () => {
    const open = new URLSearchParams(useLocation().search).get('settings') === '1';
    mocks.settingsDrawerRender(open);
    return open ? <div data-testid="bot-settings-drawer" /> : null;
  },
}));
vi.mock('../BotGroupSettingsDrawer', () => ({
  BotGroupSettingsDrawer: () => {
    const open = new URLSearchParams(useLocation().search).get('groupSettings') === '1';
    mocks.groupSettingsDrawerRender(open);
    return open ? <div data-testid="bot-group-settings-drawer" /> : null;
  },
}));
// The common outer task layout registers the sidebar for companion routes too.
vi.mock('../../cc-agent/useRegisterCCAgentSidebar', () => ({
  useRegisterCCAgentSidebar: mocks.registerTaskSidebar,
}));

function Navigation() {
  const navigate = useNavigate();
  const location = useLocation();
  const { navigateToView } = useActiveMainView();
  return (
    <>
      <output data-testid="location">{location.pathname + location.search + location.hash}</output>
      <button onClick={() => navigateToView('cc-agent')}>Tasks</button>
      <button onClick={() => navigateToView('bots')}>Buddies</button>
      {['/bots', '/bots/roster', '/bots/roster/?step=avatar#picker', '/bots/remote/host/one', '/bots/missing', '/bots/one/session/chat?settings=1', '/bots/groups/g1', '/bots/groups/g1?groupSettings=1'].map((path) => (
        <button key={path} onClick={() => navigate(path)}>
          {path}
        </button>
      ))}
    </>
  );
}
function mount(history: { current: MainViewHistory }, initialEntry = '/bots/one/session/chat') {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      maker: {
        onBotProfileChanged: () => () => {},
        onBotLifecycleChanged: () => () => {},
      },
    },
  });
  return render(
    <MainViewHistoryContext.Provider value={history}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <Navigation />
        <Routes>
          <Route path="/cc-agent" element={null} />
          <Route element={<CCAgentFeatureLayout />}>
            <Route path="/bots" element={<BotsFeatureLayout />}>
              <Route index element={null} />
              <Route path="roster" element={null} />
              <Route path="groups/:groupId" element={null} />
              <Route path="remote/:deviceId/:botId" element={null} />
              <Route path=":botId" element={null} />
              <Route path=":botId/session/:sessionId" element={null} />
            </Route>
          </Route>
        </Routes>
      </MemoryRouter>
    </MainViewHistoryContext.Provider>,
  );
}
afterEach(() => {
  cleanup();
  mocks.registerTaskSidebar.mockClear();
  mocks.settingsDrawerRender.mockClear();
  mocks.groupSettingsDrawerRender.mockClear();
});

it('registers the shared task sidebar on teammate routes', () => {
  mount({ current: { lastMatchedKey: 'bots', paths: {} } as MainViewHistory });
  expect(mocks.registerTaskSidebar).toHaveBeenCalled();
});

it.each(['/bots/roster', '/bots/roster/?step=avatar#picker'])(
  'returns through the teammate entry resolver after leaving creation at %s',
  (creationPath) => {
    const history = { current: { lastMatchedKey: 'bots', paths: {} } as MainViewHistory };
    mount(history);
    fireEvent.click(screen.getByRole('button', { name: creationPath }));
    expect(screen.getByTestId('location').textContent).toBe(creationPath);
    fireEvent.click(screen.getByRole('button', { name: 'Tasks' }));
    expect(screen.getByTestId('location').textContent).toBe('/cc-agent');
    fireEvent.click(screen.getByRole('button', { name: "Buddies" }));
    expect(screen.getByTestId('location').textContent).toBe('/bots');
    expect(history.current.lastBotId).toBe('one');
  },
);

it('uses the entry resolver after creation even without a remembered teammate', () => {
  const history = { current: { lastMatchedKey: 'bots', paths: {} } as MainViewHistory };
  mount(history, '/bots/roster');
  fireEvent.click(screen.getByRole('button', { name: 'Tasks' }));
  fireEvent.click(screen.getByRole('button', { name: "Buddies" }));
  expect(screen.getByTestId('location').textContent).toBe('/bots');
  expect(history.current.lastBotId).toBeUndefined();
});

it('still restores a remote teammate route when no creation page was visited', () => {
  const history = { current: { lastMatchedKey: 'bots', paths: {} } as MainViewHistory };
  mount(history);
  fireEvent.click(screen.getByRole('button', { name: '/bots/remote/host/one' }));
  fireEvent.click(screen.getByRole('button', { name: 'Tasks' }));
  fireEvent.click(screen.getByRole('button', { name: "Buddies" }));
  expect(screen.getByTestId('location').textContent).toBe('/bots/remote/host/one');
  expect(history.current.lastBotId).toBe('one');
});

it('remembers the visited local teammate across index, creation, remote and missing routes', () => {
  const history = { current: { lastMatchedKey: 'bots', paths: {} } as MainViewHistory };
  mount(history);
  expect(history.current.lastBotId).toBe('one');
  for (const path of ['/bots', '/bots/roster', '/bots/remote/host/one', '/bots/missing']) {
    fireEvent.click(screen.getByRole('button', { name: path }));
    expect(history.current.lastBotId).toBe('one');
  }
});

it('does not seed a new owner from the inherited router entry', () => {
  const history = {
    current: {
      lastMatchedKey: 'cc-agent',
      paths: {},
      ignoredLocationKey: 'default',
    } as MainViewHistory,
  };
  mount(history);
  expect(history.current.lastBotId).toBeUndefined();
});

// 首次进入伙伴／群聊对话时不得挂载重型设置抽屉；仅当 URL 打开对应抽屉参数时按需挂载。
it('loads drawers only on first open and lets each render the closed dialog', async () => {
  const history = { current: { lastMatchedKey: 'bots', paths: {} } as MainViewHistory };
  mount(history, '/bots/one/session/chat');
  expect(mocks.settingsDrawerRender).not.toHaveBeenCalled();
  expect(mocks.groupSettingsDrawerRender).not.toHaveBeenCalled();
  expect(screen.queryByTestId('bot-settings-drawer')).toBeNull();

  fireEvent.click(screen.getByRole('button', { name: '/bots/one/session/chat?settings=1' }));
  expect(await screen.findByTestId('bot-settings-drawer')).toBeTruthy();
  expect(mocks.groupSettingsDrawerRender).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '/bots/groups/g1' }));
  expect(screen.queryByTestId('bot-settings-drawer')).toBeNull();
  expect(mocks.settingsDrawerRender).toHaveBeenLastCalledWith(false);
  expect(mocks.groupSettingsDrawerRender).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole('button', { name: '/bots/groups/g1?groupSettings=1' }));
  expect(await screen.findByTestId('bot-group-settings-drawer')).toBeTruthy();

  fireEvent.click(screen.getByRole('button', { name: '/bots/groups/g1' }));
  expect(screen.queryByTestId('bot-group-settings-drawer')).toBeNull();
  expect(mocks.groupSettingsDrawerRender).toHaveBeenLastCalledWith(false);
});
