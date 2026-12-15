import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { remoteScheduleEventStore } from '@/scheduler/remoteScheduleEvents';
import {
  clearSessionScheduleIndexCache,
  invalidateScheduleIndexForDevice,
  isSessionBoundToScheduleInIndexCache,
  loadSharedSessionScheduleIndex,
  sessionMayHaveScheduleRuns,
} from '@/session/scheduleIndex';

afterEach(() => clearSessionScheduleIndexCache());

function maker() {
  const list = vi.fn(async () => [
    { id: 'heartbeat', name: 'PR heartbeat', status: 'active', targetSessionId: 'pr-task' },
    { id: 'nightly', name: 'Nightly', status: 'active' },
  ]);
  const listSidebarIndexRuns = vi.fn(async () => ({
    runs: [{ runId: 'r1', scheduleId: 'nightly', scheduleName: 'Nightly', scheduleStatus: 'active', sessionId: 'nightly-run', status: 'success', firedAt: 1 }],
  }));
  return { list, listSidebarIndexRuns, maker: { schedule: { list, listSidebarIndexRuns, listRuns: vi.fn() } } as unknown as Pick<MobileMakerTransport, 'schedule'> };
}

describe('task page schedule index gate', () => {
  it('loads for any task until the device index is known', () => {
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', undefined)).toBe(true);
  });

  it('skips ordinary tasks once the current index shows they have no automation binding', async () => {
    const remote = maker();
    await loadSharedSessionScheduleIndex('mac', remote.maker);
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', 'desktop')).toBe(false);
    expect(sessionMayHaveScheduleRuns('mac', 'pr-task', 'desktop')).toBe(true);
    expect(sessionMayHaveScheduleRuns('mac', 'nightly-run', 'desktop')).toBe(true);
    expect(sessionMayHaveScheduleRuns('mac', 'brand-new-run', 'scheduler')).toBe(true);
    expect(sessionMayHaveScheduleRuns('pc', 'ordinary', 'desktop')).toBe(true);
  });

  it('stays usable across run events and learns the tasks they bind', async () => {
    const remote = maker();
    await loadSharedSessionScheduleIndex('mac', remote.maker);
    remoteScheduleEventStore.apply('mac', { type: 'completed', scheduleId: 'nightly', runId: 'r2', sessionId: 'nightly-run' });
    remoteScheduleEventStore.apply('mac', { type: 'read', scheduleId: 'nightly', runId: 'r2' });
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', 'desktop')).toBe(false);
    remoteScheduleEventStore.apply('mac', { type: 'session-bound', scheduleId: 'nightly', runId: 'r3', sessionId: 'ordinary' });
    expect(isSessionBoundToScheduleInIndexCache('mac', 'ordinary')).toBe(true);
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', 'desktop')).toBe(true);
    expect(sessionMayHaveScheduleRuns('mac', 'other', 'desktop')).toBe(false);
    remoteScheduleEventStore.apply('mac', { type: 'changed', scheduleId: 'heartbeat' });
    expect(isSessionBoundToScheduleInIndexCache('mac', 'ordinary')).toBe(true);
    expect(sessionMayHaveScheduleRuns('mac', 'other', 'desktop')).toBe(true);
    remote.list.mockResolvedValueOnce([
      { id: 'heartbeat', name: 'PR heartbeat', status: 'active', targetSessionId: 'replacement' },
    ]);
    await loadSharedSessionScheduleIndex('mac', remote.maker);
    expect(isSessionBoundToScheduleInIndexCache('mac', 'pr-task')).toBe(false);
    expect(isSessionBoundToScheduleInIndexCache('mac', 'replacement')).toBe(true);
    remoteScheduleEventStore.clearDevice('mac');
  });

  it('treats a non-event reset after the index as unknown again', async () => {
    const remote = maker();
    await loadSharedSessionScheduleIndex('mac', remote.maker);
    invalidateScheduleIndexForDevice('mac');
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', 'desktop')).toBe(true);
    expect(isSessionBoundToScheduleInIndexCache('mac', 'pr-task')).toBe(true);

    await loadSharedSessionScheduleIndex('mac', remote.maker);
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', 'desktop')).toBe(false);
    clearSessionScheduleIndexCache();
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', 'desktop')).toBe(true);
    expect(isSessionBoundToScheduleInIndexCache('mac', 'pr-task')).toBe(false);
  });

  it('does not trust an index whose load overlapped a schedule event', async () => {
    const remote = maker();
    let release!: () => void;
    remote.listSidebarIndexRuns.mockImplementationOnce(async () => {
      await new Promise<void>((resolveRelease) => { release = resolveRelease; });
      return { runs: [] };
    });
    const pending = loadSharedSessionScheduleIndex('mac', remote.maker);
    await vi.waitFor(() => expect(remote.listSidebarIndexRuns).toHaveBeenCalled());
    invalidateScheduleIndexForDevice('mac');
    release();
    await pending;
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', 'desktop')).toBe(true);
  });

  it('does not let a scan from before an account switch record bindings afterwards', async () => {
    const remote = maker();
    let release!: () => void;
    remote.listSidebarIndexRuns.mockImplementationOnce(async () => {
      await new Promise<void>((resolveRelease) => { release = resolveRelease; });
      return { runs: [] };
    });
    const oldAccountScan = loadSharedSessionScheduleIndex('mac', remote.maker);
    await vi.waitFor(() => expect(remote.listSidebarIndexRuns).toHaveBeenCalled());
    clearSessionScheduleIndexCache();
    release();
    await oldAccountScan;
    expect(sessionMayHaveScheduleRuns('mac', 'pr-task', 'desktop')).toBe(true);
    expect(sessionMayHaveScheduleRuns('mac', 'ordinary', 'desktop')).toBe(true);
  });

  it('gates the task page read-marking scan before it starts', async () => {
    const page = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8').replace(/\r\n/g, '\n');
    const tree = ts.createSourceFile('session.tsx', page, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    let effect: ts.Expression | undefined;
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && node.expression.getText(tree) === 'deferScheduleIndexHydration') effect = node.arguments[0];
      ts.forEachChild(node, visit);
    }
    visit(tree);
    if (!effect) throw new Error('Missing production schedule hydration callback');
    const markSessionScheduleRunsRead = vi.fn(async () => undefined);
    const f = maker();
    await loadSharedSessionScheduleIndex('mac', f.maker);
    for (const sessionId of ['ordinary', 'pr-task']) {
      const bindings = { sessionMayHaveScheduleRuns, deviceId: 'mac', sessionId, sessionSourceForSchedule: undefined, sessionArchivedForSchedule: false,
        withTransientRemoteRetry: async (operation: () => unknown) => operation(), markSessionScheduleRunsRead, maker: f.maker,
        isActive: () => true, setScheduleFailure: vi.fn(), scheduleNoticeSource: 'test' };
      new Function(...Object.keys(bindings), `return (${effect.getText(tree)})();`)(...Object.values(bindings));
      expect(markSessionScheduleRunsRead).toHaveBeenCalledTimes(sessionId === 'ordinary' ? 0 : 1);
    }
  });
});
