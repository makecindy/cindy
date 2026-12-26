// @vitest-environment jsdom
import { useRef } from 'react';
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import type { TaskInfoField } from '../../hooks/useTaskInfoFields';
import { buildSessionInfoPieces, SessionInfoMeta } from '../SessionInfoMeta';
import { resetSessionUnmergedStoreForTests, UNMERGED_BATCH_DELAY_MS } from '../sessionUnmergedStore';
import { useSessionUnmerged } from '../useSessionUnmerged';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/contexts/PrRefsContext', () => ({
  usePrActions: () => ({ fetchStatusesForSession: vi.fn() }),
  usePrStatus: () => undefined,
}));

const LABEL = 'ccAgent.sidebar.unmergedChanges.label';
const t = (key: string) => key;
const read = vi.fn();
const task = { id: 'task', worktreePath: '/demo/.cindy-worktrees/calm-river', deviceLinkDeviceId: undefined, remoteHostId: null };

function Row({ session = task, fields = ['unmerged', 'tokens'], hasPrRef = false, isRunning = false }: {
  session?: Parameters<typeof useSessionUnmerged>[0]; fields?: readonly TaskInfoField[]; hasPrRef?: boolean; isRunning?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const unmerged = useSessionUnmerged(session, ref, { enabled: fields.includes('unmerged'), hasPrRef, isRunning });
  const pieces = buildSessionInfoPieces(
    { ...session, totalTokenUsage: 12_000 } as Session, fields, undefined, t, false, false, unmerged != null,
  );
  return <div ref={ref}><SessionInfoMeta pieces={pieces} /></div>;
}

const settle = () => act(() => vi.advanceTimersByTimeAsync(UNMERGED_BATCH_DELAY_MS));

beforeEach(() => {
  vi.useFakeTimers();
  read.mockImplementation(async ({ sessionIds }: { sessionIds: string[] }) => ({
    items: sessionIds.map(sessionId => ({ sessionId, state: 'unmerged' })),
  }));
  Object.assign(window, { electronAPI: { worktreeUnmergedStatus: read } });
});

afterEach(() => {
  cleanup();
  resetSessionUnmergedStoreForTests();
  read.mockReset();
  vi.useRealTimers();
});

it('labels a worktree task that has no pull request', async () => {
  const { container } = render(<Row />);
  expect(screen.queryByText(LABEL)).toBeNull();
  await settle();
  expect(screen.getByText(LABEL)).toBeTruthy();
  expect(container.textContent).toMatch(new RegExp(`^${LABEL}·12`));
});

it('never asks about tasks that cannot carry the label', async () => {
  render(<>
    <Row session={{ ...task, id: 'chat', worktreePath: null }} />
    <Row session={{ ...task, id: 'device', deviceLinkDeviceId: 'device-1' }} />
    <Row session={{ ...task, id: 'remote', remoteHostId: 'host-1' }} />
    <Row session={{ ...task, id: 'with-pr' }} hasPrRef />
    <Row session={{ ...task, id: 'running' }} isRunning />
  </>);
  await settle();
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByText(LABEL)).toBeNull();
});

it('follows the order chosen in task info and stops checking once turned off', async () => {
  const view = render(<Row fields={['tokens', 'unmerged']} />);
  await settle();
  expect(view.container.textContent).toMatch(new RegExp(`·${LABEL}$`));
  view.rerender(<Row fields={['tokens']} />);
  expect(screen.queryByText(LABEL)).toBeNull();
  read.mockClear();
  view.rerender(<Row fields={['tokens']} isRunning />);
  view.rerender(<Row fields={['tokens']} />);
  await act(() => vi.advanceTimersByTimeAsync(30 * 60_000));
  expect(read).not.toHaveBeenCalled();
  view.rerender(<Row fields={['tokens', 'unmerged']} />);
  await settle();
  expect(screen.getByText(LABEL)).toBeTruthy();
});

it('hides at once when a pull request appears and rechecks after a run ends', async () => {
  const view = render(<Row />);
  await settle();
  view.rerender(<Row hasPrRef />);
  expect(screen.queryByText(LABEL)).toBeNull();
  view.rerender(<Row isRunning />);
  expect(screen.queryByText(LABEL)).toBeNull();
  view.rerender(<Row />);
  await settle();
  expect(read).toHaveBeenLastCalledWith({ sessionIds: ['task'], refresh: true });
});
