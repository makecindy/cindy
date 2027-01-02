// @vitest-environment jsdom
import { StrictMode, useState } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { MAKE_DOCTOR_CHECK_IDS, type MakeDoctorReport } from '../../../../shared/cindyMakeDoctor';
import { CindyMakePreflightDialog } from '../CindyMakePreflightDialog';

const h = vi.hoisted(() => ({
  start: vi.fn(),
  cancel: vi.fn(),
  create: vi.fn(),
  navigate: vi.fn(),
  get: vi.fn(),
  prepend: vi.fn(),
  runtime: vi.fn(),
  remote: false,
  publish: undefined as undefined | ((report: MakeDoctorReport) => void),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { worktree: string; request: string }) =>
      key === 'cindyMake.code.taskTitle' && values ? `[${values.worktree}] ${values.request}` : key,
  }),
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => h.navigate }));
vi.mock('@/lib/cindyMakeDoctor', () => ({ startMakeDoctor: h.start, cancelMakeDoctor: h.cancel }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { setSessionRuntime: h.runtime } }));
vi.mock('@/lib/sessionService', () => ({ get: h.get }));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { prependCreated: h.prepend } }));
vi.mock('@/features/device-link/stickySessionOrigin', () => ({
  getStickySessionDeviceId: () => (h.remote ? 'remote' : undefined),
}));

const ready: MakeDoctorReport = {
  runId: 'run',
  mode: 'prepare',
  status: 'completed',
  platform: 'win32',
  arch: 'x64',
  checks: MAKE_DOCTOR_CHECK_IDS.map((id) => ({ id, status: 'passed' })),
  source: { status: 'ready', path: '/source' },
  upstream: { status: 'notFound', items: [] },
};
const continueButton = () => screen.getByRole('button', { name: 'cindyMake.upstream.personal' });
const clickOutside = () => {
  fireEvent.pointerDown(document.body, { button: 0, pointerType: 'mouse' });
  fireEvent.pointerUp(document.body, { button: 0, pointerType: 'mouse' });
  fireEvent.click(document.body);
};
const finishChecks = async () => {
  await waitFor(() => expect(h.publish).toBeTypeOf('function'));
  act(() => h.publish!(ready));
};
function open(sessionId?: string) {
  const close = vi.fn();
  function Host() {
    const [isOpen, setOpen] = useState(true);
    return isOpen ? (
      <CindyMakePreflightDialog
        request="  Keep my request  "
        sessionId={sessionId}
        createOptions={{ agentKind: 'codex', model: 'selected' }}
        onOpenChange={(next, result) => {
          if (result) close(next, result);
          else close(next);
          setOpen(next);
        }}
      />
    ) : null;
  }
  return {
    close,
    ...render(<Host />),
  };
}
beforeEach(() => {
  vi.clearAllMocks();
  h.remote = false;
  h.publish = undefined;
  setDataOwnerGeneration('owner', 1);
  h.start.mockImplementation((publish) => {
    h.publish = publish;
    publish({
      ...ready,
      status: 'running',
      source: undefined,
      upstream: { status: 'pending', items: [] },
    });
    return 'run';
  });
  h.cancel.mockResolvedValue(undefined);
  h.create.mockResolvedValue('code-task');
  h.get.mockResolvedValue({ id: 'code-task' });
  window.electronAPI = { ...window.electronAPI, startCindyMakeTask: h.create };
});
afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
});

describe('Make preflight confirmation boundary', () => {
  it('names the created task after the first four characters of its worktree run', async () => {
    const view = open();
    await finishChecks();
    act(() => h.publish!({ ...ready, runId: 'f428ca8b-242b-43c6-b2e5-e54bdd915f62' }));
    fireEvent.click(continueButton());
    await waitFor(() =>
      expect(h.create).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: 'f428ca8b-242b-43c6-b2e5-e54bdd915f62',
          title: '[f428] Keep my request',
        }),
      ),
    );
    await waitFor(() => expect(view.close).toHaveBeenCalledExactlyOnceWith(false, 'created'));
  });

  it('reports creation even if refreshing the session fails', async () => {
    h.prepend.mockImplementationOnce(() => { throw new Error('refresh failed'); });
    const view = open();
    await finishChecks();
    fireEvent.click(continueButton());
    await waitFor(() => expect(view.close).toHaveBeenCalledExactlyOnceWith(false, 'created'));
    expect(h.create).toHaveBeenCalledTimes(1);
  });

  it('starts checks once under StrictMode without cancelling them on the rehearsal mount', async () => {
    render(
      <StrictMode>
        <CindyMakePreflightDialog request="Fix scrolling" onOpenChange={vi.fn()} />
      </StrictMode>,
    );
    await waitFor(() => expect(h.start).toHaveBeenCalledOnce());
    expect(h.cancel).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
  });

  it.each([undefined, 'origin'])(
    'does not create or navigate during checks from %s',
    async (sessionId) => {
      open(sessionId);
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'cindyMake.upstream.personal' })).toBeNull();
      await finishChecks();
      expect(h.create).not.toHaveBeenCalled();
      expect(h.navigate).not.toHaveBeenCalled();
      fireEvent.click(continueButton());
      await waitFor(() => expect(h.navigate).toHaveBeenCalledWith('/cc-agent/code-task'));
      expect(h.create).toHaveBeenCalledExactlyOnceWith({
        originSessionId: sessionId,
        runId: 'run',
        request: '  Keep my request  ',
        title: '[run] Keep my request',
        createOptions: { agentKind: 'codex', model: 'selected' },
      });
      expect(h.runtime).toHaveBeenCalledWith('code-task', { autoTitleDisabled: true });
    },
  );

  it('lets the user continue when the official lookup failed, and says so', async () => {
    open();
    await finishChecks();
    act(() => h.publish!({ ...ready, upstream: { status: 'failed', items: [] } }));
    expect(screen.getByText('cindyMake.upstream.failedContinue')).toBeTruthy();
    expect((continueButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it.each(['found', 'notFound'] as const)(
    'keeps Continue in the footer and confirms closing after a %s upstream result',
    async (status) => {
      const view = open();
      await finishChecks();
      act(() => h.publish!({ ...ready, upstream: { status, items: [] } }));
      const card = screen.getByRole('region', { name: 'cindyMake.title' });
      expect(
        within(card).queryByRole('button', { name: 'cindyMake.upstream.personal' }),
      ).toBeNull();
      expect(screen.getAllByRole('button', { name: 'cindyMake.upstream.personal' })).toHaveLength(
        1,
      );
      expect(screen.queryByRole('button', { name: 'cindyMake.upstream.wait' })).toBeNull();
      expect(screen.queryByRole('button', { name: 'settings.cindyMake.create.cancel' })).toBeNull();
      const proceed = continueButton();
      fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
      expect((proceed as HTMLButtonElement).disabled).toBe(true);
      fireEvent.click(proceed);
      expect(view.close).not.toHaveBeenCalled();
      expect(h.create).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole('button', { name: 'cindyMake.preflight.closeConfirm' }));
      expect(view.close).toHaveBeenCalledExactlyOnceWith(false);
      expect(h.create).not.toHaveBeenCalled();
    },
  );

  it('replaces the footer cancel with a close icon and keeps checks running when staying', async () => {
    const view = open();
    await waitFor(() => expect(h.start).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button', { name: 'settings.cindyMake.create.cancel' })).toBeNull();
    const close = screen.getByRole('button', { name: 'common.dismiss' });
    fireEvent.click(close);
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(view.close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'cindyMake.preflight.keepOpen' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(h.cancel).not.toHaveBeenCalled();
    expect(view.close).not.toHaveBeenCalled();
    await waitFor(() => expect(document.activeElement).toBe(close));
  });

  it.each<{ stage: string; report: MakeDoctorReport }>([
    {
      stage: 'environment',
      report: { ...ready, status: 'running', source: undefined, upstream: undefined },
    },
    {
      stage: 'source',
      report: { ...ready, status: 'running', source: { status: 'preparing', path: '/source' } },
    },
    {
      stage: 'upstream',
      report: { ...ready, status: 'running', upstream: { status: 'searching', items: [] } },
    },
    { stage: 'ready', report: ready },
    { stage: 'ready', report: { ...ready, upstream: { status: 'found', items: [] } } },
    { stage: 'incomplete', report: { ...ready, status: 'failed' } },
    { stage: 'incomplete', report: { ...ready, status: 'cancelled' } },
    { stage: 'ready', report: { ...ready, upstream: { status: 'failed', items: [] } } },
    {
      stage: 'incomplete',
      report: { ...ready, source: undefined, upstream: { status: 'pending', items: [] } },
    },
  ])('confirms the $stage state before closing ($report.status)', async ({ stage, report }) => {
    const view = open();
    await waitFor(() => expect(h.publish).toBeTypeOf('function'));
    act(() => h.publish!(report));
    fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
    expect(screen.getByText(`cindyMake.preflight.closeDescription.${stage}`)).toBeTruthy();
    expect(view.close).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'cindyMake.preflight.closeConfirm' }));
    expect(view.close).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    if (report.status === 'running')
      expect(h.cancel).toHaveBeenCalledExactlyOnceWith('run', 'prepare');
    else expect(h.cancel).not.toHaveBeenCalled();
    expect(h.create).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
  });

  it('updates the confirmation when checks finish while it is open', async () => {
    open();
    await waitFor(() => expect(h.start).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'common.dismiss' }));
    expect(screen.getByText('cindyMake.preflight.closeDescription.environment')).toBeTruthy();
    act(() => h.publish!(ready));
    expect(screen.queryByText('cindyMake.preflight.closeDescription.environment')).toBeNull();
    expect(screen.getByText('cindyMake.preflight.closeDescription.ready')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'cindyMake.preflight.closeConfirm' }));
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('confirms Escape, and a second Escape only dismisses the confirmation', async () => {
    const view = open();
    await waitFor(() => expect(h.start).toHaveBeenCalledOnce());
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(view.close).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('confirms clicking outside the dialog and cannot dismiss confirmation through its overlay', async () => {
    const view = open();
    await waitFor(() => expect(h.start).toHaveBeenCalledOnce());
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    clickOutside();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    clickOutside();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    expect(view.close).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it('cancels unfinished checks when dismissed', async () => {
    const view = open();
    await waitFor(() => expect(h.start).toHaveBeenCalledOnce());
    view.unmount();
    expect(h.cancel).toHaveBeenCalledWith('run', 'prepare');
    expect(h.create).not.toHaveBeenCalled();
  });

  it('keeps failed creation in the dialog and retries the same run', async () => {
    h.create.mockRejectedValueOnce(new Error('failure'));
    open();
    await finishChecks();
    fireEvent.click(continueButton());
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(h.navigate).not.toHaveBeenCalled();
    fireEvent.click(continueButton());
    await waitFor(() => expect(h.navigate).toHaveBeenCalledTimes(1));
    expect(h.create.mock.calls[0][0]).toEqual(h.create.mock.calls[1][0]);
  });

  it('coalesces clicks, blocks dismissal during creation, and ignores late navigation after unmount', async () => {
    let done!: (id: string) => void;
    h.create.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          done = resolve;
        }),
    );
    const view = open();
    await finishChecks();
    fireEvent.click(continueButton());
    fireEvent.click(continueButton());
    const close = screen.getByRole('button', { name: 'cindyMake.preflight.creating' });
    expect((close as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(close);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    clickOutside();
    expect(h.create).toHaveBeenCalledTimes(1);
    expect(view.close).not.toHaveBeenCalled();
    expect(screen.queryByRole('alertdialog')).toBeNull();
    view.unmount();
    await act(async () => done('code-task'));
    expect(h.prepend).toHaveBeenCalledWith({ id: 'code-task' });
    expect(h.navigate).not.toHaveBeenCalled();
    expect(h.cancel).not.toHaveBeenCalled();
  });

  it.each(['account', 'remote'])(
    'does not create after the %s boundary changes',
    async (boundary) => {
      open();
      await finishChecks();
      if (boundary === 'account') setDataOwnerGeneration('other', 2);
      else h.remote = true;
      fireEvent.click(continueButton());
      expect(h.create).not.toHaveBeenCalled();
    },
  );

  it('ignores an old account result after confirmation', async () => {
    let done!: (id: string) => void;
    h.create.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          done = resolve;
        }),
    );
    const view = open();
    await finishChecks();
    fireEvent.click(continueButton());
    setDataOwnerGeneration('other', 2);
    await act(async () => done('old-task'));
    expect(view.close).not.toHaveBeenCalled();
    expect(h.prepend).not.toHaveBeenCalled();
    expect(h.navigate).not.toHaveBeenCalled();
  });
});
