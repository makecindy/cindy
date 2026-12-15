import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  MANUAL_PROJECT_SESSION_ORDER_KEY,
  SORT_BY_KEY,
  appendMissingSessionKeys,
  loadManualProjectSessionOrders,
  loadProjectOrder,
  loadSortBy,
  mergeVisibleManualSessionOrder,
  persistManualProjectSessionOrders,
  persistSortBy,
  reconcileManualSessionOrder,
  resolveManualSessionOrderEntry,
  retainStoredSessionKeys,
} from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';
import {
  buildMainListEntries,
  sortProjectSessionsForMainList,
  type MainListEntry,
} from '@/features/cc-agent/lib/mainListModel';
import { withProjectSessions, type ProjectNode } from '@/features/cc-agent/lib/projectGrouping';
import {
  mergedSessionOrderFromEntryIds,
  sidebarSessionEntrySortId,
  sidebarSessionEntrySessionKeys,
} from '@/features/cc-agent/lib/sidebarSessionOrder';
import type { SidebarSessionEntry } from '@/features/cc-agent/lib/automationSidebarGrouping';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';
import type { Session } from '@/lib/ccAgent.types';

const OWNER_ID = 'owner-a';

function installMemoryLocalStorage() {
  const store = new Map<string, string>();
  const fakeStorage: Storage = {
    get length() {
      return store.size;
    },
    clear() {
      store.clear();
    },
    getItem(key: string) {
      return store.has(key) ? (store.get(key) as string) : null;
    },
    setItem(key: string, value: string) {
      store.set(key, String(value));
    },
    removeItem(key: string) {
      store.delete(key);
    },
    key(index: number) {
      return Array.from(store.keys())[index] ?? null;
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).localStorage = fakeStorage;
  return store;
}

function uninstallLocalStorage(): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (globalThis as any).localStorage;
}

function session(overrides: Partial<Session> & { id: string; updatedAt: string }): Session {
  return {
    userId: 'u',
    title: overrides.id,
    workingDir: null,
    workspaceKind: 'project',
    model: 'm',
    effort: 'high',
    permissionMode: 'ask',
    providerId: null,
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: overrides.updatedAt,
    status: 'active',
    agentKind: 'cc',
    extraDirs: [],
    createdAt: overrides.updatedAt,
    ...overrides,
  } as Session;
}

function project(
  projectKey: string,
  sessions: Session[],
  deviceLinkDeviceId: string | null = null,
): ProjectNode {
  const workingDir = projectKey.slice(projectKey.lastIndexOf(':') + 1);
  return withProjectSessions(
    {
      projectKey,
      scope: deviceLinkDeviceId ? 'remote' : 'local',
      workingDir,
      remoteHostId: null,
      deviceLinkDeviceId,
      deviceLinkDeviceName: null,
      deviceLinkConnectionStatus: null,
      segments: 1,
      displayName: workingDir,
      sessions,
      latestActivityAt: '2026-01-01T00:00:00.000Z',
    },
    sessions,
  );
}

function projectSessionIds(entries: readonly MainListEntry[], projectKey: string): string[] {
  const entry = entries.find(
    (candidate): candidate is Extract<MainListEntry, { kind: 'project' }> =>
      candidate.kind === 'project' && candidate.project.projectKey === projectKey,
  );
  return entry ? entry.project.sessions.map((item) => item.id) : [];
}

function sessionKeysOf(sessions: readonly Session[]): string[] {
  return sessions.map((item) => `${item.deviceLinkDeviceId ?? ''}:${item.id}`);
}

describe('manual project session order storage', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it('persists per project under the owner-scoped sidebar key and loads it back', () => {
    persistManualProjectSessionOrders(
      {
        'local:/repo': [':b2', ':b1'],
        'device:phone:/work': [':w1'],
      },
      OWNER_ID,
    );
    const stored = JSON.parse(
      localStorage.getItem(
        sidebarOwnerStorageKey(MANUAL_PROJECT_SESSION_ORDER_KEY, OWNER_ID),
      ) as string,
    );
    expect(stored.version).toBe(1);
    expect(stored.orders['local:/repo']).toEqual([':b2', ':b1']);
    expect(loadManualProjectSessionOrders(OWNER_ID)).toEqual({
      'local:/repo': [':b2', ':b1'],
      'device:phone:/work': [':w1'],
    });
  });

  it('keeps project keys isolated per device and account', () => {
    persistManualProjectSessionOrders({ 'local:/repo': [':a1'] }, OWNER_ID);
    expect(loadManualProjectSessionOrders('owner-b')).toEqual({});
    const shared = loadManualProjectSessionOrders(OWNER_ID);
    persistManualProjectSessionOrders(
      { ...shared, 'device:phone:/repo': [':p1'] },
      OWNER_ID,
    );
    expect(loadManualProjectSessionOrders(OWNER_ID)).toEqual({
      'local:/repo': [':a1'],
      'device:phone:/repo': [':p1'],
    });
  });

  it('drops malformed payloads, unknown versions and duplicate ids', () => {
    localStorage.setItem(
      sidebarOwnerStorageKey(MANUAL_PROJECT_SESSION_ORDER_KEY, OWNER_ID),
      '{not-json',
    );
    expect(loadManualProjectSessionOrders(OWNER_ID)).toEqual({});
    localStorage.setItem(
      sidebarOwnerStorageKey(MANUAL_PROJECT_SESSION_ORDER_KEY, OWNER_ID),
      JSON.stringify({ version: 2, orders: { 'local:/repo': ['a1'] } }),
    );
    expect(loadManualProjectSessionOrders(OWNER_ID)).toEqual({});
    localStorage.setItem(
      sidebarOwnerStorageKey(MANUAL_PROJECT_SESSION_ORDER_KEY, OWNER_ID),
      JSON.stringify({ version: 1, orders: { 'local:/repo': ['a1', 7, 'a1', ''] } }),
    );
    expect(loadManualProjectSessionOrders(OWNER_ID)).toEqual({ 'local:/repo': ['a1'] });
  });
});

describe('manual task sort preference', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it('round-trips the manual option through its own stored value', () => {
    persistSortBy('manual');
    expect(localStorage.getItem(SORT_BY_KEY)).toBe('manual-order');
    expect(loadSortBy()).toBe('manual');
    persistSortBy('recency');
    expect(loadSortBy()).toBe('recency');
  });

  it('keeps the legacy manual project-order value mapped to project sorting', () => {
    localStorage.setItem(SORT_BY_KEY, 'manual');
    expect(loadSortBy()).toBe('recency');
    expect(loadProjectOrder()).toBe('custom');
  });
});

describe('reconcileManualSessionOrder', () => {
  it('keeps the stored order, ignores unknown ids and does not duplicate entries', () => {
    expect(
      reconcileManualSessionOrder(['c', 'gone', 'a', 'c'], ['a', 'b', 'c']),
    ).toEqual(['c', 'a', 'b']);
  });

  it('inserts new sessions at their fallback position without reshuffling the rest', () => {
    expect(reconcileManualSessionOrder(['b', 'c'], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(reconcileManualSessionOrder(['a', 'c'], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(reconcileManualSessionOrder(['a', 'b'], ['a', 'b', 'c'])).toEqual(['a', 'b', 'c']);
    expect(reconcileManualSessionOrder(['c', 'a', 'b'], ['d', 'a', 'b', 'c'])).toEqual([
      'd',
      'c',
      'a',
      'b',
    ]);
  });
});

describe('mergedSessionOrderFromEntryIds', () => {
  const groupEntry = (members: Session[]): SidebarSessionEntry => ({
    kind: 'automation-group',
    group: {
      id: 'auto',
      legacyId: null,
      scheduleId: 'schedule',
      scheduleStatus: 'active',
      scheduleSource: 'user',
      nextFireAt: null,
      workingDir: '/repo',
      projectConfigId: null,
      title: 'auto',
      sessions: members,
      attentionSessionIds: [],
    } as unknown as Extract<SidebarSessionEntry, { kind: 'automation-group' }>['group'],
  });

  it('keeps automation groups atomic and leaves rows below the fold in place', () => {
    const entries: SidebarSessionEntry[] = [
      { kind: 'session', session: session({ id: 'a', updatedAt: '2026-01-01T00:00:00.000Z' }) },
      groupEntry([
        session({ id: 'g1', updatedAt: '2026-01-07T00:00:00.000Z' }),
        session({ id: 'g2', updatedAt: '2026-01-08T00:00:00.000Z' }),
      ]),
      { kind: 'session', session: session({ id: 'b', updatedAt: '2026-01-03T00:00:00.000Z' }) },
      { kind: 'session', session: session({ id: 'c', updatedAt: '2026-01-04T00:00:00.000Z' }) },
      { kind: 'session', session: session({ id: 'd', updatedAt: '2026-01-05T00:00:00.000Z' }) },
      { kind: 'session', session: session({ id: 'h', updatedAt: '2026-01-06T00:00:00.000Z' }) },
    ];
    expect(
      mergedSessionOrderFromEntryIds(entries, [
        'automation-group:auto',
        ':a',
        ':b',
        ':c',
        ':d',
      ]),
    ).toEqual([':g1', ':g2', ':a', ':b', ':c', ':d', ':h']);
  });

  it('ignores stale row ids that disappeared during the drag', () => {
    const entries: SidebarSessionEntry[] = ['a', 'b', 'c', 'd', 'h', 'i'].map((id) => ({
      kind: 'session' as const,
      session: session({ id, updatedAt: '2026-01-01T00:00:00.000Z' }),
    }));
    expect(
      mergedSessionOrderFromEntryIds(entries, [':d', ':a', ':gone', ':b', ':c']),
    ).toEqual([':d', ':a', ':b', ':c', ':h', ':i']);
  });

  it('expands automation members in their own order and ignores unknown entry ids', () => {
    const entries: SidebarSessionEntry[] = [
      { kind: 'session', session: session({ id: 'a', updatedAt: '2026-01-01T00:00:00.000Z' }) },
      groupEntry([
        session({ id: 'b', updatedAt: '2026-01-02T00:00:00.000Z' }),
        session({ id: 'c', updatedAt: '2026-01-03T00:00:00.000Z' }),
      ]),
    ];
    expect(mergedSessionOrderFromEntryIds(entries, ['automation-group:auto', ':a', ':missing'])).toEqual([
      ':b',
      ':c',
      ':a',
    ]);
  });
});

describe('retainStoredSessionKeys', () => {
  it('re-inserts stored keys by their nearest stored neighbours', () => {
    expect(retainStoredSessionKeys(['d', 'n', 'a', 'b', 'c'], ['a', 'b', 'c', 'd', 'e'])).toEqual([
      'd',
      'e',
      'n',
      'a',
      'b',
      'c',
    ]);
    expect(retainStoredSessionKeys(['x', 'a'], ['p', 'x', 'a'])).toEqual(['p', 'x', 'a']);
  });
});

describe('retainStoredSessionKeys hidden subsequence', () => {
  it('reinserts a hidden automation member beside its moved group', () => {
    const groups: Record<string, string> = { g1: 'g', g2: 'g', g3: 'g' };
    expect(
      retainStoredSessionKeys(['a', 'b', 'g2', 'g3'], ['a', 'g1', 'g2', 'g3', 'b'], (key) => groups[key] ?? null),
    ).toEqual(['a', 'b', 'g2', 'g3', 'g1']);
  });

  it('keeps filtered-out rows in their stored relative order', () => {
    expect(retainStoredSessionKeys(['b', 'a', 'c'], ['a', 'x', 'b', 'y', 'c'])).toEqual([
      'b',
      'a',
      'x',
      'y',
      'c',
    ]);
  });
});

describe('reconcileManualSessionOrder first manual order', () => {
  it('keeps hidden rows in fallback order when the first reorder was filtered', () => {
    expect(reconcileManualSessionOrder(['b', 'a', 'c'], ['a', 'x', 'b', 'y', 'c'])).toEqual([
      'b',
      'a',
      'x',
      'y',
      'c',
    ]);
  });
});

describe('reconcileManualSessionOrder automation groups', () => {
  it('places a new group member next to its existing group instead of the fallback slot', () => {
    const groups: Record<string, string> = { g1: 'g', g2: 'g', g3: 'g' };
    expect(
      reconcileManualSessionOrder(['a', 'g1', 'g2', 'b'], ['g3', 'a', 'g1', 'g2', 'b'], (key) =>
        groups[key] ?? null,
      ),
    ).toEqual(['a', 'g1', 'g2', 'g3', 'b']);
  });
});

describe('resolveManualSessionOrderEntry', () => {
  it('finds a stored order through the project comparison identity', () => {
    const orders = { 'local:c:/repo': [':a', ':b'] };
    expect(resolveManualSessionOrderEntry(orders, 'local:C:/repo', 'win32')).toEqual({
      key: 'local:c:/repo',
      order: [':a', ':b'],
    });
    expect(resolveManualSessionOrderEntry(orders, 'local:D:/repo', 'win32')).toEqual({
      key: 'local:D:/repo',
      order: [],
    });
  });
});

describe('mergeVisibleManualSessionOrder', () => {
  const active = [':a', ':b', ':c', ':d'];

  it('reorders visible sessions and keeps hidden ones at their relative positions', () => {
    expect(mergeVisibleManualSessionOrder(active, [':c', ':a'])).toEqual([
      ':c',
      ':b',
      ':a',
      ':d',
    ]);
    expect(mergeVisibleManualSessionOrder(active, [':d', ':a'])).toEqual([
      ':d',
      ':b',
      ':c',
      ':a',
    ]);
  });

  it('drops ids that are not active and keeps the current order for an empty reorder', () => {
    expect(mergeVisibleManualSessionOrder(active, [':b', ':unknown'])).toEqual(active);
    expect(mergeVisibleManualSessionOrder(active, [])).toEqual(active);
  });

  it('keeps sessions hidden by the current filter at their stored positions', () => {
    const stored = [':x', ':a', ':b'];
    const base = appendMissingSessionKeys(stored, [':a', ':b']);
    expect(base).toEqual([':x', ':a', ':b']);
    expect(mergeVisibleManualSessionOrder(base, [':b', ':a'])).toEqual([':x', ':b', ':a']);
  });

  it('appends newly seen sessions once and keeps the stored order first', () => {
    expect(appendMissingSessionKeys([':b', ':a', ':b'], [':a', ':c', ':c'])).toEqual([
      ':b',
      ':a',
      ':c',
    ]);
  });
});

describe('project session manual sorting', () => {
  const older = session({ id: 'older', updatedAt: '2026-01-01T00:00:00.000Z' });
  const middle = session({ id: 'middle', updatedAt: '2026-01-02T00:00:00.000Z' });
  const newer = session({ id: 'newer', updatedAt: '2026-01-03T00:00:00.000Z' });

  it('applies the stored order for a project that was dragged', () => {
    expect(
      sortProjectSessionsForMainList(
        [older, middle, newer],
        'manual',
        sessionKeysOf([newer, older, middle]),
      ).map((item) => item.id),
    ).toEqual(['newer', 'older', 'middle']);
  });

  it('follows the default rule while a project has no stored order', () => {
    expect(
      sortProjectSessionsForMainList([older, middle, newer], 'manual', undefined).map(
        (item) => item.id,
      ),
    ).toEqual(['newer', 'middle', 'older']);
  });

  it('inserts a new session by the default rule without reshuffling stored order', () => {
    const stored = sessionKeysOf([newer, older]);
    expect(
      sortProjectSessionsForMainList([older, middle, newer], 'manual', stored).map(
        (item) => item.id,
      ),
    ).toEqual(['newer', 'middle', 'older']);
  });

  it('keeps recency ordering untouched for non-manual modes', () => {
    expect(
      sortProjectSessionsForMainList(
        [older, middle, newer],
        'recency',
        sessionKeysOf([newer, older, middle]),
      ).map((item) => item.id),
    ).toEqual(['newer', 'middle', 'older']);
  });
});

describe('buildMainListEntries with manual session sort', () => {
  const alpha = session({ id: 'a1', updatedAt: '2026-01-03T00:00:00.000Z' });
  const alphaOld = session({ id: 'a2', updatedAt: '2026-01-01T00:00:00.000Z' });
  const beta = session({ id: 'b1', updatedAt: '2026-01-04T00:00:00.000Z' });
  const betaOld = session({ id: 'b2', updatedAt: '2026-01-02T00:00:00.000Z' });
  const dialogue = session({ id: 'd1', updatedAt: '2026-01-05T00:00:00.000Z' });

  it('orders each project independently and leaves untouched projects on the default rule', () => {
    const entries = buildMainListEntries({
      projects: [
        project('local:/alpha', [alpha, alphaOld]),
        project('local:/beta', [beta, betaOld]),
      ],
      dialogues: [dialogue],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'manual',
      manualProjectOrder: [],
      manualSessionOrders: { 'local:/alpha': sessionKeysOf([alphaOld, alpha]) },
    });
    expect(projectSessionIds(entries, 'local:/alpha')).toEqual(['a2', 'a1']);
    expect(projectSessionIds(entries, 'local:/beta')).toEqual(['b1', 'b2']);
  });

  it('matches a stored order across platform case differences', () => {
    const entries = buildMainListEntries({
      projects: [project('local:C:/repo', [alpha, alphaOld])],
      dialogues: [],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'manual',
      projectOrder: 'activity',
      manualProjectOrder: [],
      manualSessionOrders: { 'local:c:/repo': sessionKeysOf([alphaOld, alpha]) },
      projectKeyScope: 'win32',
    });
    expect(projectSessionIds(entries, 'local:C:/repo')).toEqual(['a2', 'a1']);
  });

  it('keeps remote device projects separated from local projects with the same path', () => {
    const remote = session({
      id: 'r1',
      updatedAt: '2026-01-06T00:00:00.000Z',
      deviceLinkDeviceId: 'phone',
    });
    const remoteOld = session({
      id: 'r2',
      updatedAt: '2026-01-02T00:00:00.000Z',
      deviceLinkDeviceId: 'phone',
    });
    const entries = buildMainListEntries({
      projects: [
        project('local:/repo', [alpha, alphaOld]),
        project('device:phone:/repo', [remote, remoteOld], 'phone'),
      ],
      dialogues: [],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'manual',
      manualProjectOrder: [],
      manualSessionOrders: { 'device:phone:/repo': sessionKeysOf([remoteOld, remote]) },
    });
    expect(projectSessionIds(entries, 'local:/repo')).toEqual(['a1', 'a2']);
    expect(projectSessionIds(entries, 'device:phone:/repo')).toEqual(['r2', 'r1']);
  });

  it('falls back to recency for dialogues and group ordering in manual mode', () => {
    const entries = buildMainListEntries({
      projects: [project('local:/alpha', [alphaOld, alpha])],
      dialogues: [dialogue],
      groupBy: 'project',
      groupDialogue: true,
      sortBy: 'manual',
      manualProjectOrder: [],
      manualSessionOrders: {},
    });
    expect(entries.map((entry) => entry.kind)).toEqual(['dialogue-group', 'project']);
    const dialogueEntry = entries[0] as Extract<MainListEntry, { kind: 'dialogue-group' }>;
    expect(dialogueEntry.sessions.map((item) => item.id)).toEqual(['d1']);
  });
});

describe('sidebar session entry order helpers', () => {
  it('maps session and automation group entries to their session row keys', () => {
    const entries: SidebarSessionEntry[] = [
      { kind: 'session', session: session({ id: 'a', updatedAt: '2026-01-01T00:00:00.000Z' }) },
      {
        kind: 'automation-group',
        group: {
          id: 'auto',
          legacyId: null,
          scheduleId: 'schedule',
          scheduleStatus: 'active',
          scheduleSource: 'user',
          nextFireAt: null,
          workingDir: '/repo',
          projectConfigId: null,
          title: 'auto',
          sessions: [
            session({ id: 'b', updatedAt: '2026-01-02T00:00:00.000Z' }),
            session({ id: 'c', updatedAt: '2026-01-03T00:00:00.000Z' }),
          ],
          attentionSessionIds: [],
        } as unknown as Extract<SidebarSessionEntry, { kind: 'automation-group' }>['group'],
      },
    ];
    expect(entries.map(sidebarSessionEntrySortId)).toEqual([':a', 'automation-group:auto']);
    expect(sidebarSessionEntrySessionKeys(entries[1] as SidebarSessionEntry)).toEqual([':b', ':c']);
    expect(
      mergedSessionOrderFromEntryIds(entries, ['automation-group:auto', ':a', ':missing']),
    ).toEqual([':b', ':c', ':a']);
  });
});
