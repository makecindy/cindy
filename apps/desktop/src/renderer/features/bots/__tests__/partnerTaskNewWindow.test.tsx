// @vitest-environment jsdom
import { transferableAbortController } from 'node:util';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, isRouteErrorResponse, RouterProvider, useLocation, useRouteError } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { __resetSecondaryWindowStateForTests } from '@/lib/secondaryWindow';
import { SecondaryWindowBootGate } from '@/features/cc-agent/SecondaryWindowBootGate';
import { BotIconStripActiveTasks, BotSidebarNestedTasks } from '../BotSidebarNestedTasks';
import { classifyBotWorkspaceTasks } from '../useBotWorkspaceData';

const h = vi.hoisted(() => ({
  session: null as unknown,
  confirmOrigin: vi.fn(),
  openWindow: vi.fn(async (..._args: unknown[]) => undefined),
}));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en', resolvedLanguage: 'en' } }),
}));
vi.mock('@/lib/makerTransport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/makerTransport')>()),
  getSessionFor: async () => h.session,
}));
vi.mock('@/features/device-link/confirmSessionOrigin', () => ({ confirmSessionOrigin: h.confirmOrigin }));

function makeTask(id: string, deviceId?: string): Session {
  return {
    id, title: 'Weekly report', status: 'active', source: 'desktop', orcaRole: null,
    userSendAt: '2026-12-06T09:40:00Z', createdAt: '2026-12-06T09:00:00Z', updatedAt: '2026-12-06T09:40:00Z',
    ...(deviceId ? { deviceLinkDeviceId: deviceId } : {}),
  } as Session;
}

function Location() {
  return <output data-testid="location">{useLocation().pathname}</output>;
}

function RouteFailure() {
  const error = useRouteError();
  return <><Location /><output data-testid="failure">{isRouteErrorResponse(error) ? error.status : String(error)}</output></>;
}

function bootWindowWith([target, deviceId]: unknown[]) {
  const query = new URLSearchParams({ secondaryWindow: '1', bootSession: String(target) });
  if (deviceId) query.set('bootDevice', String(deviceId));
  window.history.replaceState(null, '', `/?${query}`);
  const router = createMemoryRouter([{
    path: '/',
    errorElement: <RouteFailure />,
    children: [{
      path: 'cc-agent',
      children: [
        { index: true, element: <Location /> },
        { path: 'boot', element: <SecondaryWindowBootGate /> },
        { path: 'files/:sessionId', element: <Location /> },
        { path: 'orca/:sessionId', element: <Location /> },
        { path: ':sessionId', element: <Location /> },
      ],
    }],
  }], { initialEntries: ['/cc-agent/boot'] });
  render(<RouterProvider router={router} />);
}

const nativeAbortController = transferableAbortController();

beforeEach(() => {
  vi.stubGlobal('AbortController', nativeAbortController.constructor);
  vi.stubGlobal('AbortSignal', nativeAbortController.signal.constructor);
  h.openWindow.mockClear();
  h.confirmOrigin.mockReset();
  __resetSecondaryWindowStateForTests();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'win32', maker: { openSessionInNewWindow: h.openWindow } },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
  Reflect.deleteProperty(window, 'electronAPI');
});

it.each([
  ['list', 'ctrl-click', undefined],
  ['list', 'middle-click', 'remote-pc'],
  ['avatar', 'ctrl-click', 'remote-pc'],
  ['avatar', 'middle-click', undefined],
] as const)('opens a partner task from the %s with %s in a new window on that task (device %s)', async (mode, gesture, deviceId) => {
  const task = makeTask(`${mode}-${gesture}`, deviceId);
  h.session = task;
  h.confirmOrigin.mockResolvedValue(task);
  const summary = classifyBotWorkspaceTasks([task], new Set(), new Map([[task.id, 'done']]), new Map(), () => null);
  const bot = { id: 'bot-1', name: 'Cindy', sessionId: 'root-s1' };
  const partnerRoute = '/bots/bot-1/session/root-s1';
  const element = mode === 'list' ? (
    <BotSidebarNestedTasks bot={bot} partnerRoute={partnerRoute} partnerSelected cloudHome={false} summary={summary} expanded activeTaskId={null} />
  ) : (
    <BotIconStripActiveTasks expanded activeTaskId={null} onToggleExpand={() => {}} entries={summary.sidebarTasks.map((item) => ({
      partnerKey: 'local:bot-1', bot, partnerRoute, partnerSelected: true, cloudHome: false, item,
    }))} />
  );
  render(<RouterProvider router={createMemoryRouter([{ path: '*', element }], { initialEntries: [partnerRoute] })} />);

  const title = screen.getByText('Weekly report');
  if (gesture === 'ctrl-click') fireEvent.click(title, { ctrlKey: true });
  else fireEvent(title, new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
  await waitFor(() => expect(h.openWindow).toHaveBeenCalledOnce());
  const opened = h.openWindow.mock.calls[0]!;
  expect(opened).toEqual([task.id, deviceId, undefined]);
  cleanup();

  bootWindowWith(opened);
  await waitFor(() => expect(screen.getByTestId('location').textContent).toBe(`/cc-agent/${task.id}`));
  expect(screen.queryByTestId('failure')).toBeNull();
  if (deviceId) expect(h.confirmOrigin).toHaveBeenCalledWith(task.id, deviceId, expect.any(Function));
  else expect(h.confirmOrigin).not.toHaveBeenCalled();
});
