// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { clearTaskReads, recordTaskRead, useTaskReadNotices } from '@/features/device-link/remoteTaskReads';
import { RemoteTaskReadDetails, RemoteTaskRecovery } from '../RemoteTaskReadDetails';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, args?: { time?: string; device?: string }) =>
      [key.split('.').at(-1), args?.device, args?.time].filter(Boolean).join(' '),
  }),
}));

function Notices() {
  const rows = useTaskReadNotices().map((read) => ({ ...read, name: read.deviceId, online: true }));
  const failures = rows.filter((row) => row.failure);
  return (
    <div data-remote-task-notices>
      {failures.length > 0 && <RemoteTaskReadDetails failures={failures} />}
      {rows.filter((row) => row.recoveredAt !== null).map((row) => <RemoteTaskRecovery key={row.deviceId} row={row} />)}
      <button type="button" data-task-scope-trigger>Next task</button>
    </div>
  );
}

afterEach(() => {
  cleanup();
  clearTaskReads();
  vi.useRealTimers();
});

it('exposes separate read evidence through a focusable native disclosure', async () => {
  const user = userEvent.setup();
  recordTaskRead('Studio', 'active', null);
  recordTaskRead('Studio', 'active', 'timeout');
  recordTaskRead('Laptop', 'active', 'disconnected');
  render(<Notices />);
  const summary = screen.getByText('details');
  await user.tab();
  expect(document.activeElement).toBe(summary);
  expect(summary.tagName).toBe('SUMMARY');
  await user.click(summary);
  expect(summary.closest('details')?.open).toBe(true);
  expect(screen.getAllByText(/online/)).toHaveLength(2);
  expect(screen.getByText('timeout').parentElement?.textContent).toContain('last ');
  expect(screen.getByText('disconnected').parentElement?.textContent).toContain('never');
  await user.click(summary);
  expect(summary.closest('details')?.open).toBe(false);
  expect(document.activeElement).toBe(summary);
});

it('keeps the keyboard in the list on recovery and follows the normal Tab order', async () => {
  const user = userEvent.setup();
  recordTaskRead('Studio', 'active', 'timeout');
  render(<Notices />);
  await user.click(screen.getByText('details'));
  expect(document.querySelector('details')?.open).toBe(true);
  await act(async () => recordTaskRead('Studio', 'active', null));
  expect(document.activeElement).toBe(screen.getByRole('status'));
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Next task' }));
});

it('leaves focus elsewhere untouched and returns to details if the recovery was interrupted', async () => {
  const user = userEvent.setup();
  recordTaskRead('Studio', 'active', 'timeout');
  render(<Notices />);
  const next = screen.getByRole('button');
  await user.click(next);
  await act(async () => recordTaskRead('Studio', 'active', null));
  expect(document.activeElement).toBe(next);
  await act(async () => recordTaskRead('Studio', 'active', 'timeout'));
  await user.click(screen.getByText('details'));
  await act(async () => recordTaskRead('Studio', 'active', null));
  await act(async () => recordTaskRead('Studio', 'active', 'disconnected'));
  expect(document.activeElement).toBe(screen.getByText('details'));
});

it('keeps keyboard focus in the list when the focused recovery expires', async () => {
  vi.useFakeTimers();
  recordTaskRead('Studio', 'active', 'timeout');
  render(<Notices />);
  screen.getByText('details').focus();
  await act(async () => recordTaskRead('Studio', 'active', null));
  expect(document.activeElement).toBe(screen.getByRole('status'));
  await act(async () => { vi.advanceTimersByTime(6000); });
  expect(screen.queryByRole('status')).toBeNull();
  expect(document.activeElement).toBe(screen.getByRole('button'));
});

it('cancels the old recovery when another failure interrupts it', () => {
  vi.useFakeTimers();
  render(<Notices />);
  act(() => recordTaskRead('Studio', 'active', 'timeout'));
  act(() => recordTaskRead('Studio', 'active', null));
  act(() => { vi.advanceTimersByTime(3000); });
  act(() => recordTaskRead('Studio', 'active', 'disconnected'));
  expect(screen.queryByRole('status')).toBeNull();
  act(() => recordTaskRead('Studio', 'active', null));
  act(() => { vi.advanceTimersByTime(3000); });
  expect(screen.getByRole('status').textContent).toBe('recovered Studio');
  act(() => { vi.advanceTimersByTime(3000); });
  expect(screen.queryByRole('status')).toBeNull();
});

it('only announces a fresh success after failure and drops notices on removal', () => {
  vi.useFakeTimers();
  render(<Notices />);
  act(() => recordTaskRead('Studio', 'active', null));
  expect(screen.queryByRole('status')).toBeNull();
  act(() => recordTaskRead('Studio', 'active', 'timeout'));
  act(() => recordTaskRead('Studio', 'archived', null));
  expect(screen.queryByRole('status')).toBeNull();
  act(() => recordTaskRead('Studio', 'active', null));
  expect(screen.getByRole('status').textContent).toBe('recovered Studio');
  act(() => { vi.advanceTimersByTime(6000); });
  expect(screen.queryByRole('status')).toBeNull();
  act(() => recordTaskRead('Studio', 'active', 'unknown'));
  act(() => clearTaskReads('Studio'));
  expect(screen.queryByText('details')).toBeNull();
  expect(screen.queryByRole('status')).toBeNull();
});
