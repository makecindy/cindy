// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResidentExecutorStatus } from '@cindy/maker-shared/resident-executor';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { ResidentRestartButton } from '../ResidentRestartButton';
import { useResidentExecutor } from '../../hooks/useResidentExecutor';

function status(state: ResidentExecutorStatus['state']): ResidentExecutorStatus {
  return {
    state,
    startedAt: null,
    restartCount: 0,
    memoryMb: null,
    lastError: null,
    pid: null,
  };
}

function stub(residentStatus: (id: string) => Promise<ResidentExecutorStatus>, restartResident?: (id: string) => Promise<ResidentExecutorStatus>) {
  const residentStatusMock = vi.fn(residentStatus);
  const restartMock = vi.fn(restartResident ?? residentStatus);
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    maker: { schedule: { residentStatus: residentStatusMock, restartResident: restartMock } },
  };
  return { residentStatusMock, restartMock };
}

afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('restarting a resident executor', () => {
  it('is unavailable while the automation is paused and available once enabled', () => {
    const onRestart = vi.fn();
    const { rerender } = render(
      <ResidentRestartButton status={status('running')} automationStatus="paused" onRestart={onRestart} />,
    );
    const button = screen.getByRole('button', { name: 'scheduler.resident.restart' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(onRestart).not.toHaveBeenCalled();

    rerender(
      <ResidentRestartButton status={status('running')} automationStatus="active" onRestart={onRestart} />,
    );
    const enabled = screen.getByRole('button', { name: 'scheduler.resident.restart' }) as HTMLButtonElement;
    expect(enabled.disabled).toBe(false);
    fireEvent.click(enabled);
    expect(onRestart).toHaveBeenCalledTimes(1);
  });

  it.each(['unknown', 'stopped'] as const)('is unavailable when the executor is %s', (state) => {
    render(<ResidentRestartButton status={status(state)} automationStatus="active" onRestart={() => undefined} />);
    expect((screen.getByRole('button', { name: 'scheduler.resident.restart' }) as HTMLButtonElement).disabled)
      .toBe(true);
  });

  it('re-reads the executor immediately after the automation is enabled', async () => {
    const { residentStatusMock } = stub(async () => status('starting'));
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useResidentExecutor('s1', true, enabled),
      { initialProps: { enabled: false } },
    );

    await waitFor(() => expect(residentStatusMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.status?.state).toBe('starting'));

    residentStatusMock.mockClear();
    rerender({ enabled: true });
    await waitFor(() => expect(residentStatusMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(result.current.status?.state).toBe('starting'));
  });

  it('uses the restart reading as the next status and leaves enable state untouched', async () => {
    const { restartMock } = stub(async () => status('circuit_open'), async () => status('starting'));
    const { result } = renderHook(() => useResidentExecutor('s1', true, true));
    await waitFor(() => expect(result.current.status?.state).toBe('circuit_open'));

    await act(async () => {
      await result.current.restart();
    });
    expect(restartMock).toHaveBeenCalledWith('s1');
    expect(result.current.status?.state).toBe('starting');
  });
});
