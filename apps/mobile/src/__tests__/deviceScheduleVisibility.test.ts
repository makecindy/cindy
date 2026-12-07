import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { beforeEach, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import {
  invalidateScheduleIndexForDevice,
  invalidateScheduleIndexesAfterLinkRecovery,
  isCurrentSessionScheduleIndex,
  loadSharedSessionScheduleIndex,
  noteScheduleEventInIndexCache,
  resetScheduleIndexThrottleForTesting,
  SCHEDULE_INDEX_EVENT_COALESCE_MS,
} from '@/session/scheduleIndex';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';

// Execute the screen's actual effect, including its guards, rather than copying
// them into a test helper. The shared loader remains real to check cache reuse.
const source = ts.createSourceFile('screen.tsx', readFileSync('app/devices/[deviceId].tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let effectSource = '';
let dependencies: string[] = [];
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect'
    && node.arguments[0]?.getText(source).includes('loadSharedSessionScheduleIndex')) {
    effectSource = node.arguments[0].getText(source);
    dependencies = (node.arguments[1] as ts.ArrayLiteralExpression).elements.map((e) => e.getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);
const runEffect = new Function('bindings', ts.transpile(`
  const { appStateActive, canLoadScheduleIndex, deviceId, getMobileAuthOwner, isCurrentSessionScheduleIndex,
    includeScheduleHistory, isMobileAuthOwnerCurrent, lastSyncedAt, listQueryScope, listQueryScopeRef,
    loadSharedSessionScheduleIndex, maker, scheduleEventSnapshot, screenFocused, setScheduleIndex } = bindings;
  (${effectSource})();
`));
beforeEach(resetScheduleIndexThrottleForTesting);

it.each(['blur', 'background'] as const)('reloads a cancelled first index after %s with no schedule events', async (reason) => {
  expect(dependencies).toEqual(expect.arrayContaining(['screenFocused', 'appStateActive', 'lastSyncedAt']));
  let focused = reason !== 'blur';
  let foreground = reason !== 'background';
  const canStart = () => focused && foreground;
  const list = vi.fn(async () => []);
  const maker = { schedule: { list, listRuns: vi.fn(async () => []) } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
  // sessions:list settled after leaving the screen; its subsequent scan cancels.
  await expect(loadSharedSessionScheduleIndex('device', maker, canStart)).rejects.toThrow('consumer inactive');
  const setIndex = vi.fn();
  const pending: Promise<unknown>[] = [];
  const load: typeof loadSharedSessionScheduleIndex = (...args) => {
    const result = loadSharedSessionScheduleIndex(...args);
    pending.push(result);
    return result;
  };
  const listQueryScope = { deviceId: 'device', filter: 'active', includeScheduleHistory: false };
  const run = (lastSyncedAt: number | null = 1) => runEffect({
    appStateActive: foreground, canLoadScheduleIndex: canStart, deviceId: 'device', getMobileAuthOwner,
    isCurrentSessionScheduleIndex, includeScheduleHistory: false, isMobileAuthOwnerCurrent, lastSyncedAt,
    listQueryScope, listQueryScopeRef: { current: listQueryScope }, loadSharedSessionScheduleIndex: load, maker,
    scheduleEventSnapshot: { sessionIndexVersion: 0, scheduleListVersion: 0, unreadClearVersion: 0 },
    screenFocused: focused, setScheduleIndex: setIndex,
  });
  run();
  expect(list).not.toHaveBeenCalled();
  focused = foreground = true;
  run(null);
  expect(list).not.toHaveBeenCalled();
  run();
  run(); // Repeated visible triggers still share the pending scan.
  await Promise.all(pending);
  expect(list).toHaveBeenCalledTimes(1);
  expect(setIndex).toHaveBeenCalledWith(new Map());
  // Further visits reuse the same success cache rather than scanning again.
  run();
  await Promise.all(pending);
  expect(list).toHaveBeenCalledTimes(1);
});

it.each([false, true])('applies a fresh recovery read from the queued history refresh, but not an invalidated response (invalidated=%s)', async (invalidated) => {
  vi.useFakeTimers();
  try {
    const deviceId = 'recovery-history-device';
    const listQueryScope = { deviceId, filter: 'all', includeScheduleHistory: true };
    const setScheduleIndex = vi.fn();
    let finish!: (value: { runs: unknown[] }) => void;
    const wire = new Promise<{ runs: unknown[] }>(resolve => { finish = resolve; });
    const listSidebarIndexRuns = vi.fn().mockResolvedValueOnce({ runs: [] }).mockReturnValueOnce(wire);
    const maker = { schedule: { list: async () => [], listSidebarIndexRuns } } as unknown as Pick<MobileMakerTransport, 'schedule'>;
    await loadSharedSessionScheduleIndex(deviceId, maker, undefined, { includeHistory: true });
    noteScheduleEventInIndexCache(deviceId, { invalidate: true, sessionId: 'task', scheduleListChanged: false });
    const pending: Promise<unknown>[] = [];
    const load: typeof loadSharedSessionScheduleIndex = (...args) => {
      const result = loadSharedSessionScheduleIndex(...args);
      pending.push(result);
      return result;
    };
    runEffect({ appStateActive: true, canLoadScheduleIndex: () => true, deviceId, getMobileAuthOwner,
      isCurrentSessionScheduleIndex, includeScheduleHistory: true, isMobileAuthOwnerCurrent, lastSyncedAt: 1,
      listQueryScope, listQueryScopeRef: { current: listQueryScope }, loadSharedSessionScheduleIndex: load, maker,
      scheduleEventSnapshot: { sessionIndexVersion: 1, scheduleListVersion: 0, unreadClearVersion: 0 },
      screenFocused: true, setScheduleIndex });
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(1);
    invalidateScheduleIndexesAfterLinkRecovery(deviceId);
    await vi.advanceTimersByTimeAsync(0);
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
    if (invalidated) invalidateScheduleIndexForDevice(deviceId);
    finish({ runs: [] });
    await Promise.all(pending);
    expect(setScheduleIndex).toHaveBeenCalledTimes(invalidated ? 0 : 1);
    await vi.advanceTimersByTimeAsync(SCHEDULE_INDEX_EVENT_COALESCE_MS);
    expect(listSidebarIndexRuns).toHaveBeenCalledTimes(2);
  } finally {
    resetScheduleIndexThrottleForTesting();
    vi.useRealTimers();
  }
});
