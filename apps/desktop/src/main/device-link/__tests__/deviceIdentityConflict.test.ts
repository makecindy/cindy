import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createDeviceIdentityConflictMonitor,
  DEVICE_IDENTITY_CONFLICT_QUIET_MS,
  type DeviceIdentityConflict,
  type DeviceIdentityDirectoryRow,
} from '../deviceIdentityConflict.js';

function harness(localNames: string[], rows: () => Promise<readonly DeviceIdentityDirectoryRow[]>) {
  const changes: Array<DeviceIdentityConflict | null> = [];
  const readDirectory = vi.fn(rows);
  const monitor = createDeviceIdentityConflictMonitor({
    selfDeviceId: () => 'self-id',
    localDeviceNames: () => localNames,
    readDirectory,
    onChange: (conflict) => changes.push(conflict),
  });
  return { monitor, changes, readDirectory };
}

describe('device identity conflict monitor', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_700_000_000_000); });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['the same name', 'MY-PC'],
    ['the same name with different case and spacing', '  my-pc '],
    ['a server-truncated long name', 'A'.repeat(64)],
  ])('a computer that reports %s is never flagged, and one replacement reads nothing', async (_label, reported) => {
    const local = reported.startsWith('A') ? ['A'.repeat(90)] : ['MY-PC'];
    const h = harness(local, async () => [{ deviceId: 'self-id', isSelf: true, selfName: reported }]);
    h.monitor.noteReplaced();
    h.monitor.noteReplaced();
    expect(h.readDirectory).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(15_000);
    h.monitor.noteReplaced();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.readDirectory).toHaveBeenCalledTimes(1);
    expect(h.changes).toEqual([]);
    expect(h.monitor.current()).toBeNull();
  });

  it('confirms another computer by its reported name, reads at most once a minute, and clears after a quiet period', async () => {
    const h = harness(['MY-PC'], async () => [
      { deviceId: 'peer', isSelf: false, selfName: 'Laptop' },
      { deviceId: 'relay-self', isSelf: true, selfName: 'A-AAA-202611-14' },
    ]);
    h.monitor.noteReplaced();
    await vi.advanceTimersByTimeAsync(15_000);
    h.monitor.noteReplaced();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.changes).toEqual([{ otherDeviceName: 'A-AAA-202611-14', detectedAt: 1_700_000_015_000 }]);

    await vi.advanceTimersByTimeAsync(15_000);
    h.monitor.noteReplaced();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.readDirectory).toHaveBeenCalledTimes(1);
    expect(h.changes).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(DEVICE_IDENTITY_CONFLICT_QUIET_MS);
    expect(h.changes.at(-1)).toBeNull();
    expect(h.monitor.current()).toBeNull();
  });

  it('drops a directory answer that arrives after an account switch', async () => {
    let answer!: (rows: readonly DeviceIdentityDirectoryRow[]) => void;
    const h = harness(['MY-PC'], () => new Promise((resolve) => { answer = resolve; }));
    h.monitor.noteReplaced();
    await vi.advanceTimersByTimeAsync(15_000);
    h.monitor.noteReplaced();
    h.monitor.reset();
    answer([{ deviceId: 'self-id', isSelf: true, selfName: 'Other-PC' }]);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.changes).toEqual([]);
  });
});
