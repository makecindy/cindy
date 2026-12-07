// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { GlobalCompactionSettings } from '../GlobalCompactionSettings';

const mocks = vi.hoisted(() => ({
  get: vi.fn<() => Promise<{ pct: number; source: 'global' | 'default' }>>(),
  set: vi.fn<(pct: number | null, owner: { dataOwnerId: string | null; ownerGeneration: number }) => Promise<void>>(),
  toastError: vi.fn(),
  providersChanged: null as null | (() => void),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values?.pct === undefined ? key : `${key} ${values.pct}`,
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError } }));
vi.mock('@/components/ui/slider', () => ({
  Slider: ({
    value,
    onValueChange,
    onValueCommit,
    onValueCancel,
    ...props
  }: {
    value?: number[];
    onValueChange?: (value: number[]) => void;
    onValueCommit?: (value: number[]) => void;
    onValueCancel?: (value: number[]) => void;
    'aria-label'?: string;
    'data-setting-id'?: string;
    min?: number;
    max?: number;
    step?: number;
  }) => (
    <input
      {...props}
      type="range"
      value={value?.[0] ?? 90}
      onChange={(event) => onValueChange?.([Number(event.currentTarget.value)])}
      onBlur={(event) => onValueCommit?.([Number(event.currentTarget.value)])}
      onPointerCancel={() => onValueCancel?.(value ?? [90])}
    />
  ),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function slider() {
  return screen.getByRole('slider', {
    name: 'settings.providers.globalCompaction.sliderAria',
  }) as HTMLInputElement;
}

beforeEach(() => {
  vi.clearAllMocks();
  setDataOwnerGeneration('owner-a', 1);
  mocks.get.mockResolvedValue({ pct: 90, source: 'default' });
  mocks.set.mockResolvedValue(undefined);
  mocks.providersChanged = null;
  Object.assign(window, {
    electronAPI: {
      maker: {
        getGlobalModelCompaction: mocks.get,
        setGlobalModelCompaction: mocks.set,
        onProvidersChanged: (listener: () => void) => {
          mocks.providersChanged = listener;
          return () => { mocks.providersChanged = null; };
        },
      },
    },
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('global compaction settings', () => {
  it('rolls a failed save back to the stored value', async () => {
    mocks.set.mockRejectedValueOnce(new Error('write failed'));
    render(<GlobalCompactionSettings />);
    await waitFor(() => expect(slider().value).toBe('90'));

    fireEvent.change(slider(), { target: { value: '80' } });
    expect(slider().value).toBe('80');
    fireEvent.blur(slider());

    await waitFor(() => expect(slider().value).toBe('90'));
    expect(mocks.toastError).toHaveBeenCalledWith('settings.providers.globalCompaction.saveFailed');
  });

  it('keeps the newest value when overlapping saves finish out of order', async () => {
    vi.useFakeTimers();
    const first = deferred<void>();
    const second = deferred<void>();
    mocks.set.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    let stored = 90;
    mocks.get.mockImplementation(async () => ({ pct: stored, source: stored === 90 ? 'default' : 'global' }));
    render(<GlobalCompactionSettings />);
    await act(async () => {});

    fireEvent.change(slider(), { target: { value: '80' } });
    fireEvent.blur(slider());
    fireEvent.change(slider(), { target: { value: '75' } });
    fireEvent.blur(slider());
    act(() => { vi.advanceTimersByTime(350); });
    expect(mocks.set).toHaveBeenCalledTimes(2);

    stored = 75;
    await act(async () => { second.resolve(); await second.promise; });
    expect(slider().value).toBe('75');
    // A late response from the older request must not replace the latest edit.
    await act(async () => { first.resolve(); await first.promise; });
    expect(slider().value).toBe('75');
  });

  it('drops the old owner preview and keeps the new owner value after an account switch', async () => {
    const oldWrite = deferred<void>();
    mocks.set.mockReturnValueOnce(oldWrite.promise);
    render(<GlobalCompactionSettings />);
    await waitFor(() => expect(slider().value).toBe('90'));

    fireEvent.change(slider(), { target: { value: '80' } });
    fireEvent.blur(slider());
    expect(slider().value).toBe('80');

    mocks.get.mockResolvedValue({ pct: 60, source: 'global' });
    await act(async () => { setDataOwnerGeneration('owner-b', 2); });
    await waitFor(() => expect(slider().value).toBe('60'));
    expect(mocks.set).toHaveBeenCalledWith(80, { dataOwnerId: 'owner-a', ownerGeneration: 1 });

    await act(async () => { oldWrite.resolve(); await oldWrite.promise; });
    await waitFor(() => expect(slider().value).toBe('60'));
  });
});
