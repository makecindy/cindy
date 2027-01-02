import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('mobile remote session bootstrap', () => {
  it('asks the controlled desktop to include active pinned sessions outside the recent window', () => {
    const homeSource = readFileSync(resolve(process.cwd(), 'src/session/HomeSurface.tsx'), 'utf8');
    const detailSource = readFileSync(resolve(process.cwd(), 'app/devices/[deviceId].tsx'), 'utf8');
    const listWithPinned =
      /local-db:sessions:list'[\s\S]{0,280}\{ includePinned: true, fresh: true, taskPage: true \}/;

    expect(homeSource).toMatch(listWithPinned);
    expect(detailSource).toMatch(listWithPinned);
  });

  it('shares centrally invalidated detail refreshes for schedule-list and unread-clear events', () => {
    const detailSource = readFileSync(resolve(process.cwd(), 'app/devices/[deviceId].tsx'), 'utf8');
    const eventSource = readFileSync(resolve(process.cwd(), 'src/scheduler/remoteScheduleEvents.ts'), 'utf8');

    expect(detailSource).toContain('scheduleEventSnapshot.scheduleListVersion === 0');
    expect(detailSource).toContain('scheduleEventSnapshot.unreadClearVersion === 0');
    const sharedLoad = 'loadSharedSessionScheduleIndex(deviceId, maker, canLoadScheduleIndex,';
    expect(detailSource.split(sharedLoad)).toHaveLength(3);
    expect(detailSource).toContain(`${sharedLoad} { includeHistory: includeScheduleHistory })`);
    expect(detailSource).toMatch(/loadSharedSessionScheduleIndex\(deviceId, maker, canLoadScheduleIndex, \{\s*includeHistory: includeScheduleHistory, explicitRefresh,\s*\}\)/);
    expect(detailSource).not.toContain('{ force: true }');
    expect(eventSource).toContain('projection.refresh.sessionIndex || projection.refresh.scheduleList || clearsUnread');
    expect(eventSource).toContain('noteScheduleEventInIndexCache(deviceId, {');
    expect(eventSource).toContain('invalidate: projection.refresh.sessionIndex || projection.refresh.scheduleList || clearsUnread,');
    const indexSource = readFileSync(resolve(process.cwd(), 'src/session/scheduleIndex.ts'), 'utf8');
    expect(indexSource).toMatch(/if \(change\.invalidate\) \{\s*for \(const cache of scheduleIndexCaches\) invalidateScheduleIndexEntry\(cache, deviceId, true\);/);
    expect(detailSource).toContain('scheduleEventSnapshot.scheduleListVersion,');
    expect(detailSource).toContain('scheduleEventSnapshot.unreadClearVersion,');
  });
});
