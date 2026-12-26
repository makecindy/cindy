import { describe, expect, it } from 'vitest';

import {
  matchesSidebarSessionStatus,
  shouldRefreshLocalSessionsOnRouteChange,
} from '@/features/cc-agent/lib/sidebarSessionStatusFilter';
import type { SessionStatus } from '@/lib/ccAgent.types';

function row(status: SessionStatus, remote = false) {
  return {
    status,
    ...(remote ? { deviceLinkDeviceId: 'device-a' } : {}),
  };
}

describe('matchesSidebarSessionStatus', () => {
  it('远程行始终按用户选择筛选，不受本地旧桶或失败请求影响', () => {
    expect(matchesSidebarSessionStatus(row('archived', true), 'archived', 'active')).toBe(true);
    expect(matchesSidebarSessionStatus(row('active', true), 'archived', 'active')).toBe(false);
    expect(matchesSidebarSessionStatus(row('active', true), 'all', 'archived')).toBe(true);
    expect(matchesSidebarSessionStatus(row('archived', true), 'all', 'active')).toBe(true);
  });

  it('本地行继续跟随实际已落地的桶，all 桶才按用户选择收窄', () => {
    expect(matchesSidebarSessionStatus(row('active'), 'archived', 'active')).toBe(true);
    expect(matchesSidebarSessionStatus(row('archived'), 'archived', 'active')).toBe(false);
    expect(matchesSidebarSessionStatus(row('active'), 'archived', 'all')).toBe(false);
    expect(matchesSidebarSessionStatus(row('archived'), 'archived', 'all')).toBe(true);
  });
});

describe('shouldRefreshLocalSessionsOnRouteChange', () => {
  const activeRow = { id: 'local-active', status: 'active' as const };
  const archivedRow = { id: 'local-archived', status: 'archived' as const };

  it.each(['new', 'new-dialogue', 'scheduled', 'boot', 'files'])(
    'skips non-session cc-agent route segment %s',
    (segment) => {
      expect(
        shouldRefreshLocalSessionsOnRouteChange({
          activeSessionId: segment,
          activeViewedDeviceId: undefined,
          includeArchived: 'active',
          visibleLocalSessions: [activeRow],
          allLocalSessions: [activeRow, archivedRow],
        }),
      ).toBe(false);
    },
  );

  it('skips remote sessions, already-visible sessions, and known cross-status sessions', () => {
    expect(
      shouldRefreshLocalSessionsOnRouteChange({
        activeSessionId: 'remote-1',
        activeViewedDeviceId: 'peer-1',
        includeArchived: 'active',
        visibleLocalSessions: [activeRow],
        allLocalSessions: [activeRow],
      }),
    ).toBe(false);

    expect(
      shouldRefreshLocalSessionsOnRouteChange({
        activeSessionId: 'local-active',
        activeViewedDeviceId: undefined,
        includeArchived: 'active',
        visibleLocalSessions: [activeRow],
        allLocalSessions: [activeRow],
      }),
    ).toBe(false);

    expect(
      shouldRefreshLocalSessionsOnRouteChange({
        activeSessionId: 'local-archived',
        activeViewedDeviceId: undefined,
        includeArchived: 'active',
        visibleLocalSessions: [activeRow],
        allLocalSessions: [activeRow, archivedRow],
      }),
    ).toBe(false);

    expect(
      shouldRefreshLocalSessionsOnRouteChange({
        activeSessionId: 'local-active',
        activeViewedDeviceId: undefined,
        includeArchived: 'archived',
        visibleLocalSessions: [archivedRow],
        allLocalSessions: [activeRow, archivedRow],
      }),
    ).toBe(false);
  });

  it('refreshes when navigating to a genuinely uncached local session or provisional draft', () => {
    expect(
      shouldRefreshLocalSessionsOnRouteChange({
        activeSessionId: 'provisional-draft-1',
        activeViewedDeviceId: undefined,
        includeArchived: 'active',
        visibleLocalSessions: [activeRow],
        allLocalSessions: [activeRow],
      }),
    ).toBe(true);

    expect(
      shouldRefreshLocalSessionsOnRouteChange({
        activeSessionId: 'local-active',
        activeViewedDeviceId: undefined,
        includeArchived: 'all',
        visibleLocalSessions: [],
        allLocalSessions: [activeRow],
      }),
    ).toBe(true);
  });
});
