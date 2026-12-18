// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResidentExecutorStatus } from '@cindy/maker-shared/resident-executor';

const viewVisibility = vi.hoisted(() => ({ shown: true }));

vi.mock('@/hooks/useWindowVisible', () => ({
  useWindowShown: () => viewVisibility.shown,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { count?: number; duration?: string; mb?: number; status?: string }) => {
      if (options?.count !== undefined) return `${key}:${options.count}`;
      if (options?.status !== undefined) return `${key}:${options.status}`;
      return key;
    },
  }),
}));

import { ResidentExecutorPanel } from '../ResidentExecutorPanel';

function status(overrides: Partial<ResidentExecutorStatus>): ResidentExecutorStatus {
  return {
    state: 'running',
    startedAt: 1_000,
    restartCount: 0,
    memoryMb: 32,
    lastError: null,
    pid: 7,
    ...overrides,
  };
}

function stubLog(impl: () => Promise<{ lines: string[]; restartMarkers: Array<{ afterLine: number; count: number }> }>) {
  const residentLog = vi.fn(impl);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { schedule: { residentLog } },
  };
  return residentLog;
}

afterEach(() => {
  cleanup();
  viewVisibility.shown = true;
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('ResidentExecutorPanel', () => {
  it.each(['starting', 'running', 'restarting', 'unresponsive', 'circuit_open', 'ended', 'stopping', 'unknown'] as const)(
    'shows the visible state %s and its one-line description',
    (state) => {
      render(<ResidentExecutorPanel scheduleId="s1" status={status({ state, startedAt: state === 'unknown' ? null : 1_000 })} />);
      expect(screen.getByText(`scheduler.resident.state.${state}`)).toBeTruthy();
      expect(screen.getByText(`scheduler.resident.desc.${state}`)).toBeTruthy();
    },
  );

  it('hides the executor row once stopped because the automation is disabled', () => {
    const { container } = render(<ResidentExecutorPanel scheduleId="s1" status={status({ state: 'stopped' })} />);
    expect(container.firstChild).toBeNull();
  });

  it('shows unknown rather than guessing when the executor cannot be read', () => {
    render(<ResidentExecutorPanel scheduleId="s1" status={null} />);
    expect(screen.getByText('scheduler.resident.state.unknown')).toBeTruthy();
    expect(screen.queryByText('scheduler.resident.state.running')).toBeNull();
  });

  it('shows runtime, restart count and memory from the latest reading', () => {
    render(<ResidentExecutorPanel scheduleId="s1" status={status({ restartCount: 3, memoryMb: 64 })} />);
    expect(screen.getByText('scheduler.resident.uptime')).toBeTruthy();
    expect(screen.getByText('scheduler.resident.restarts:3')).toBeTruthy();
    expect(screen.getByText('scheduler.resident.memory')).toBeTruthy();
    for (const label of ['scheduler.resident.uptime', 'scheduler.resident.restarts:3', 'scheduler.resident.memory']) {
      expect(screen.getByText(label).className).toContain('tabular-nums');
    }
  });

  it('hides the log control when logs only exist on another computer', () => {
    render(<ResidentExecutorPanel scheduleId="s1" status={status({})} logsAvailable={false} />);
    expect(screen.getByText('scheduler.resident.state.running')).toBeTruthy();
    expect(screen.queryByText('scheduler.resident.logShow')).toBeNull();
  });

  it('reads the log on open, keeps it fresh while open, caps it at 200 lines and marks restarts', async () => {
    const lines = Array.from({ length: 201 }, (_, index) => `line-${index}`);
    const residentLog = stubLog(async () => ({ lines, restartMarkers: [{ afterLine: 1, count: 2 }] }));
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    try {
      render(<ResidentExecutorPanel scheduleId="s1" status={status({})} />);
      expect(residentLog).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: 'scheduler.resident.logShow' }));
      await waitFor(() => expect(residentLog).toHaveBeenCalledTimes(1));
      await screen.findByText(/line-200/);

      const pre = document.querySelector('pre');
      expect(pre?.textContent).not.toContain('line-0\n');
      expect(pre?.textContent).toContain('scheduler.resident.restartMarker:2');
      expect(pre?.textContent).toContain('line-200');
      expect(screen.queryByRole('textbox')).toBeNull();

      const poll = intervalSpy.mock.calls.find(([, delay]) => delay === 5000)?.[0] as () => void;
      expect(poll).toBeTypeOf('function');
      await act(async () => { poll(); await Promise.resolve(); });
      await waitFor(() => expect(residentLog).toHaveBeenCalledTimes(2));
    } finally {
      intervalSpy.mockRestore();
    }
  });

  it('reloads the log when the panel is reopened', async () => {
    const residentLog = stubLog(async () => ({ lines: ['opened'], restartMarkers: [] }));
    render(<ResidentExecutorPanel scheduleId="s1" status={status({})} />);
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.resident.logShow' }));
    await waitFor(() => expect(residentLog).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.resident.logHide' }));
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.resident.logShow' }));
    await waitFor(() => expect(residentLog).toHaveBeenCalledTimes(2));
  });

  it('stops reading and polling the log while the window is hidden', async () => {
    viewVisibility.shown = false;
    const residentLog = stubLog(async () => ({ lines: ['hidden'], restartMarkers: [] }));
    const { rerender } = render(<ResidentExecutorPanel scheduleId="s1" status={status({})} />);
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.resident.logShow' }));
    expect(residentLog).not.toHaveBeenCalled();

    viewVisibility.shown = true;
    rerender(<ResidentExecutorPanel scheduleId="s1" status={status({})} />);
    await waitFor(() => expect(residentLog).toHaveBeenCalledTimes(1));
    await screen.findByText(/hidden/);
  });

  it('stops polling as soon as the log is no longer shown', async () => {
    const residentLog = stubLog(async () => ({ lines: ['visible'], restartMarkers: [] }));
    const intervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearSpy = vi.spyOn(globalThis, 'clearInterval');
    try {
      const { rerender } = render(<ResidentExecutorPanel scheduleId="s1" status={status({})} />);
      fireEvent.click(screen.getByRole('button', { name: 'scheduler.resident.logShow' }));
      await waitFor(() => expect(residentLog).toHaveBeenCalledTimes(1));
      const timers = intervalSpy.mock.results
        .filter((_, index) => intervalSpy.mock.calls[index]?.[1] === 5000)
        .map((result) => result.value);
      expect(timers).toHaveLength(1);

      rerender(<ResidentExecutorPanel scheduleId="s1" status={status({ state: 'stopped' })} />);
      expect(clearSpy).toHaveBeenCalledWith(timers[0]);

      rerender(<ResidentExecutorPanel scheduleId="s1" status={status({})} logsAvailable={false} />);
      expect(screen.queryByRole('button', { name: 'scheduler.resident.logShow' })).toBeNull();
      expect(intervalSpy.mock.calls.filter(([, delay]) => delay === 5000)).toHaveLength(1);
    } finally {
      intervalSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });

  it('reads the new log instead of showing an empty one when the executor restarts while open', async () => {
    const residentLog = stubLog(async () => ({ lines: ['first-generation'], restartMarkers: [] }));
    const { rerender } = render(
      <ResidentExecutorPanel scheduleId="s1" status={status({})} refreshKey="1000:0" />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'scheduler.resident.logShow' }));
    await screen.findByText(/first-generation/);

    residentLog.mockImplementation(async () => ({ lines: ['second-generation'], restartMarkers: [] }));
    rerender(<ResidentExecutorPanel scheduleId="s1" status={status({})} refreshKey="2000:1" />);
    await screen.findByText(/second-generation/);
    await waitFor(() => expect(residentLog).toHaveBeenCalledTimes(2));
    expect(screen.queryByText('scheduler.resident.logEmpty')).toBeNull();
  });
});
