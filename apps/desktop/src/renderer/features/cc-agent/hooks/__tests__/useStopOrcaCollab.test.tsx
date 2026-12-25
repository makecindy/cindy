// @vitest-environment jsdom

import { transferableAbortController } from 'node:util';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RouterProvider, createHashRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  disableOrca: vi.fn(),
  confirm: vi.fn(),
  refreshInBackground: vi.fn(),
}));

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));

vi.mock('@/lib/makerTransport', () => ({
  makerApiForSticky: () => ({ disableOrca: mocks.disableOrca }),
}));

vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: { refreshInBackground: mocks.refreshInBackground },
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn() },
}));

vi.mock('@/lib/logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

import { useStopOrcaCollab, type StopOrcaCollabApi } from '../useStopOrcaCollab';

const LEAD_ID = 'lead-1';
const routers: Array<ReturnType<typeof createHashRouter>> = [];

const nativeAbortController = transferableAbortController();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('AbortController', nativeAbortController.constructor);
  vi.stubGlobal('AbortSignal', nativeAbortController.signal.constructor);
  mocks.confirm.mockResolvedValue(true);
  window.history.replaceState(null, '', `#/cc-agent/${LEAD_ID}`);
});

afterEach(() => {
  cleanup();
  for (const router of routers.splice(0)) router.dispose();
  vi.unstubAllGlobals();
});

function renderLeadRoute() {
  const api: { current: StopOrcaCollabApi | null } = { current: null };
  function LeadRouteProbe() {
    api.current = useStopOrcaCollab({ leadSessionId: LEAD_ID });
    return null;
  }
  const router = createHashRouter([{ path: '*', element: <LeadRouteProbe /> }]);
  routers.push(router);
  render(<RouterProvider router={router} />);
  return { router, api };
}

describe('useStopOrcaCollab navigation after disableOrca', () => {
  it.each([
    ['新建任务页', '/cc-agent/new'],
    ['其他任务', '/cc-agent/other-task'],
    ['同一任务的文件页', `/cc-agent/files/${LEAD_ID}`],
  ])('keeps the page the user moved to (%s) while the stop request was pending', async (_label, route) => {
    let finishDisable!: (value: { ok: true }) => void;
    mocks.disableOrca.mockReturnValue(
      new Promise<{ ok: true }>((resolve) => {
        finishDisable = resolve;
      }),
    );
    const { router, api } = renderLeadRoute();

    let stopped!: Promise<boolean>;
    await act(async () => {
      stopped = api.current!.requestStop();
      await vi.waitFor(() => expect(mocks.disableOrca).toHaveBeenCalledWith(LEAD_ID));
    });

    await act(async () => {
      await router.navigate(route);
    });
    await act(async () => {
      finishDisable({ ok: true });
      await expect(stopped).resolves.toBe(true);
    });

    expect(router.state.location.pathname).toBe(route);
    expect(window.location.hash).toBe(`#${route}`);
  });

  it('still returns to the plain Lead route when the user stayed on that Lead', async () => {
    window.history.replaceState(null, '', `#/cc-agent/orca/${LEAD_ID}`);
    mocks.disableOrca.mockResolvedValue({ ok: true });
    const { router, api } = renderLeadRoute();

    await act(async () => {
      await expect(api.current!.requestStop()).resolves.toBe(true);
    });

    expect(router.state.location.pathname).toBe(`/cc-agent/${LEAD_ID}`);
    expect(mocks.refreshInBackground).toHaveBeenCalledWith('active', 'stop-orca-collab');
  });
});
