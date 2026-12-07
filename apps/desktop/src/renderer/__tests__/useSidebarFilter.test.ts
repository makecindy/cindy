/**
 * useSidebarFilter — vitest unit tests (F-PJ-10 V0.5.1)
 * ---------------------------------------------------------------------------
 * vitest 在 node 环境下运行（apps/desktop/vitest.config.ts environment: 'node'），
 * 项目未引入 jsdom / @testing-library/react，因此本测试覆盖 hook 的"纯函数核心"
 * （helpers/sidebarFilterCore.ts），策略与 projectGrouping.test.ts 一致。
 *
 * 测试矩阵：
 *   1. loadStatus / loadProjects / loadGroupBy / loadLastActivity / loadSortBy 默认 + 持久化 + 异常容错
 *   2. nextProjectsAfterToggle 五条路径（'all' → [wd]、加新、取消其一、0 选回退、未变化）
 *   3. gcProjectsAgainstActive：'all' 直返、无变化、剔除后空回退、保留剩余
 *   4. persist 往返：status / projects / groupBy / lastActivity / sortBy
 */

import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { __testing as vintageTesting } from '@/features/cc-agent/lib/sidebarInstallVintage';

import {
  CREATORS_KEY,
  loadCreators,
  persistCreators,
  nextCreatorsAfterToggle,
  STATUS_KEY,
  VENDOR_KEY,
  loadVendor,
  persistVendor,
  nextVendorAfterToggle,
  harnessFilterPredicate,
  type FilterVendor,
  PROJECTS_KEY,
  GROUP_BY_KEY,
  GROUP_DIALOGUE_KEY,
  GROUP_AUTOMATION_KEY,
  loadGroupPlugin,
  persistGroupPlugin,
  LAST_ACTIVITY_KEY,
  SORT_BY_KEY,
  PROJECT_ORDER_KEY,
  TASK_INFO_KEY,
  MANUAL_PROJECT_ORDER_KEY,
  DEVICE_GROUP_COLLAPSED_KEY,
  loadDeviceGroupCollapsedKeys,
  DIALOGUE_GROUP_COLLAPSED_KEY,
  DIALOGUE_GROUP_ALL_KEY,
  loadStatus,
  loadProjects,
  loadGroupBy,
  loadLastActivity,
  loadSortBy,
  loadTaskInfoFields,
  loadManualProjectOrder,
  loadDialogueGroupCollapsedKeys,
  persistDialogueGroupCollapsedKeys,
  loadPinnedSectionCollapsed,
  persistPinnedSectionCollapsed,
  persistStatus,
  persistProjects,
  persistGroupBy,
  persistLastActivity,
  persistSortBy,
  persistProjectOrder,
  persistTaskInfoFields,
  nextTaskInfoAfterToggle,
  persistManualProjectOrder,
  DIALOGUE_FILTER_KEY,
  nextProjectsAfterToggle,
  includeProjectInFilter,
  loadProjectOrder,
  migrateLegacyManualSort,
  projectFilterIncludes,
  removeProjectsFromFilter,
  gcProjectsAgainstActive,
  normalizeManualProjectOrder,
  moveManualProjectOrder,
  normalizeManualPinnedOrder,
  mergeVisibleReorder,
  applyVisibleProjectReorder,
  snapshotManualProjectOrder,
  type FilterProjects,
} from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';
import { sidebarOwnerStorageKey } from '@/lib/sidebarOwnerStorage';

const OWNER_ID = 'owner-a';

function ownerKey(baseKey: string): string {
  return sidebarOwnerStorageKey(baseKey, OWNER_ID);
}

/* ------------ in-memory localStorage shim ------------ */

interface MemStorage {
  store: Map<string, string>;
}

function installMemoryLocalStorage(): MemStorage {
  const mem: MemStorage = { store: new Map() };
  const fakeStorage: Storage = {
    get length() {
      return mem.store.size;
    },
    clear() {
      mem.store.clear();
    },
    getItem(key: string) {
      return mem.store.has(key) ? (mem.store.get(key) as string) : null;
    },
    setItem(key: string, value: string) {
      mem.store.set(key, String(value));
    },
    removeItem(key: string) {
      mem.store.delete(key);
    },
    key(idx: number) {
      return Array.from(mem.store.keys())[idx] ?? null;
    },
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).localStorage = fakeStorage;
  return mem;
}

function uninstallLocalStorage(): void {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  delete (globalThis as any).localStorage;
}

/* ============================== load* ============================== */

describe('loadStatus', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it("defaults to 'active' when storage is empty", () => {
    expect(loadStatus()).toBe('active');
  });

  it("returns 'archived' / 'all' when persisted", () => {
    localStorage.setItem(STATUS_KEY, 'archived');
    expect(loadStatus()).toBe('archived');
    localStorage.setItem(STATUS_KEY, 'all');
    expect(loadStatus()).toBe('all');
  });

  it("falls back to 'active' on illegal value", () => {
    localStorage.setItem(STATUS_KEY, 'bogus');
    expect(loadStatus()).toBe('active');
  });

  it("returns 'active' when localStorage is unavailable", () => {
    uninstallLocalStorage();
    expect(loadStatus()).toBe('active');
  });
});

describe('loadProjects', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it("defaults to 'all' when storage is empty", () => {
    expect(loadProjects(OWNER_ID)).toBe('all');
  });

  it("returns 'all' when persisted as the literal 'all'", () => {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify('all'));
    expect(loadProjects(OWNER_ID)).toBe('all');
  });

  it('returns the persisted array', () => {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(['/a/b', '/c/d']));
    expect(loadProjects(OWNER_ID)).toEqual(['local:/a/b', 'local:/c/d']);
  });

  it("falls back to 'all' on empty array", () => {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify([]));
    expect(loadProjects(OWNER_ID)).toBe('all');
  });

  it('preserves the dialogue sentinel in persisted project filters', () => {
    persistProjects([DIALOGUE_FILTER_KEY, '/a/b'], OWNER_ID);
    expect(loadProjects(OWNER_ID)).toEqual([DIALOGUE_FILTER_KEY, 'local:/a/b']);
  });

  it('cleans non-string entries from a mixed array', () => {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify(['/a/b', 42, null, '/c/d', '']));
    expect(loadProjects(OWNER_ID)).toEqual(['local:/a/b', 'local:/c/d']);
  });

  it("falls back to 'all' on broken JSON", () => {
    localStorage.setItem(PROJECTS_KEY, '{not-json');
    expect(loadProjects(OWNER_ID)).toBe('all');
  });

  it("falls back to 'all' on shape mismatch (object instead of array)", () => {
    localStorage.setItem(PROJECTS_KEY, JSON.stringify({ foo: 'bar' }));
    expect(loadProjects(OWNER_ID)).toBe('all');
  });

  it("returns 'all' when localStorage is unavailable", () => {
    uninstallLocalStorage();
    expect(loadProjects(OWNER_ID)).toBe('all');
  });
});

describe('loadGroupBy', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it("defaults to 'project' when storage is empty", () => {
    expect(loadGroupBy()).toBe('project');
  });

  it("returns 'flat' / 'project' when persisted", () => {
    localStorage.setItem(GROUP_BY_KEY, 'flat');
    expect(loadGroupBy()).toBe('flat');
    localStorage.setItem(GROUP_BY_KEY, 'project');
    expect(loadGroupBy()).toBe('project');
  });

  it("falls back to 'project' on illegal value", () => {
    localStorage.setItem(GROUP_BY_KEY, 'environment');
    expect(loadGroupBy()).toBe('project');
  });

  it("returns 'project' when localStorage is unavailable", () => {
    uninstallLocalStorage();
    expect(loadGroupBy()).toBe('project');
  });

  // 侧边栏重设计 D 期:按日期分组已删除;老用户存量 'date' 静默回退默认。
  it("falls back to 'project' on the removed 'date' legacy value", () => {
    localStorage.setItem(GROUP_BY_KEY, 'date');
    expect(loadGroupBy()).toBe('project');
  });
});

describe('plugin-page grouping preference', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(uninstallLocalStorage);

  it('uses the shared grouping default and restores its own saved value without rewriting other groups', () => {
    localStorage.setItem(GROUP_BY_KEY, 'flat');
    localStorage.setItem(GROUP_DIALOGUE_KEY, 'false');
    localStorage.setItem(GROUP_AUTOMATION_KEY, 'false');
    expect(loadGroupPlugin()).toBe(true);
    persistGroupPlugin(false);
    expect(loadGroupPlugin()).toBe(false);
    persistGroupPlugin(true);
    expect(loadGroupPlugin()).toBe(true);
    expect(localStorage.getItem(GROUP_BY_KEY)).toBe('flat');
    expect(localStorage.getItem(GROUP_DIALOGUE_KEY)).toBe('false');
    expect(localStorage.getItem(GROUP_AUTOMATION_KEY)).toBe('false');
  });
});

describe('loadLastActivity', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it("defaults to 'all' when storage is empty", () => {
    expect(loadLastActivity()).toBe('all');
  });

  it('returns persisted activity ranges', () => {
    localStorage.setItem(LAST_ACTIVITY_KEY, '1d');
    expect(loadLastActivity()).toBe('1d');
    localStorage.setItem(LAST_ACTIVITY_KEY, '30d');
    expect(loadLastActivity()).toBe('30d');
  });

  it("falls back to 'all' on illegal value", () => {
    localStorage.setItem(LAST_ACTIVITY_KEY, '90d');
    expect(loadLastActivity()).toBe('all');
  });

  it("returns 'all' when localStorage is unavailable", () => {
    uninstallLocalStorage();
    expect(loadLastActivity()).toBe('all');
  });
});

describe('loadSortBy', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it("defaults to 'recency' when storage is empty", () => {
    expect(loadSortBy()).toBe('recency');
  });

  it('returns persisted sort modes', () => {
    localStorage.setItem(SORT_BY_KEY, 'priority');
    expect(loadSortBy()).toBe('priority');
    localStorage.setItem(SORT_BY_KEY, 'recency');
    expect(loadSortBy()).toBe('recency');
  });

  it("falls back to 'recency' on illegal value", () => {
    localStorage.setItem(SORT_BY_KEY, 'project');
    expect(loadSortBy()).toBe('recency');
  });

  it("falls back to 'recency' on the removed 'alphabetic' legacy value", () => {
    // 侧边栏重设计裁决:按名称排序已删除;老用户存量值静默回退默认。
    localStorage.setItem(SORT_BY_KEY, 'alphabetic');
    expect(loadSortBy()).toBe('recency');
  });

  it("falls back to 'recency' on the removed 'time' (oldest-first) legacy value", () => {
    // 2026-08-12 用户裁决:「最早优先」删除,时间排序只保留最近活动在前一档;
    // 存量值静默回退到 recency(菜单文案「按时间排序」)。
    localStorage.setItem(SORT_BY_KEY, 'time');
    expect(loadSortBy()).toBe('recency');
  });

  it("returns 'recency' when localStorage is unavailable", () => {
    uninstallLocalStorage();
    expect(loadSortBy()).toBe('recency');
  });
});

describe('loadProjectOrder', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    vintageTesting.resetMemo();
  });
  afterEach(() => {
    uninstallLocalStorage();
    vintageTesting.resetMemo();
  });

  // 2026-11-28 user decision: project rows keep a manual order by default. It applies to new
  // installs only; an install already in use keeps following its tasks (sidebar-redesign-plan §3.0).
  it('defaults a new install to the manual order and keeps it on the next launch', () => {
    expect(loadProjectOrder()).toBe('custom');
    // By the next launch the install has usage traces and is no longer "new": the choice must be saved.
    localStorage.setItem('cc-agent.lastChatView.v1', '{"kind":"new"}');
    vintageTesting.resetMemo();
    expect(loadProjectOrder()).toBe('custom');
  });

  it.each([
    ['classified as new by an earlier version', 'fresh'],
    ['classified as upgraded by an earlier version', 'legacy'],
  ])('keeps following tasks on an install %s', (_name, vintage) => {
    localStorage.setItem(vintageTesting.INSTALL_VINTAGE_KEY, vintage);
    expect(loadProjectOrder()).toBe('activity');
    expect(localStorage.getItem(PROJECT_ORDER_KEY)).toBeNull();
  });

  it('keeps following tasks on an install that shows earlier use but was never classified', () => {
    localStorage.setItem('sidebar.cardMode', 'card');
    expect(loadProjectOrder()).toBe('activity');
  });

  it('returns persisted project order', () => {
    persistProjectOrder('custom');
    expect(loadProjectOrder()).toBe('custom');
    persistProjectOrder('activity');
    expect(loadProjectOrder()).toBe('activity');
  });

  it('maps leftover sortBy=manual to custom when projectOrder is unset', () => {
    localStorage.setItem(SORT_BY_KEY, 'manual');
    expect(loadProjectOrder()).toBe('custom');
    expect(loadSortBy()).toBe('recency');
  });
});

describe('migrateLegacyManualSort', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it('rewrites sortBy=manual to recency + custom project order', () => {
    localStorage.setItem(SORT_BY_KEY, 'manual');
    migrateLegacyManualSort();
    expect(localStorage.getItem(SORT_BY_KEY)).toBe('recency');
    expect(localStorage.getItem(PROJECT_ORDER_KEY)).toBe('custom');
    expect(loadSortBy()).toBe('recency');
    expect(loadProjectOrder()).toBe('custom');
  });

  it('does not overwrite an explicit projectOrder', () => {
    localStorage.setItem(SORT_BY_KEY, 'manual');
    persistProjectOrder('activity');
    migrateLegacyManualSort();
    expect(loadSortBy()).toBe('recency');
    expect(loadProjectOrder()).toBe('activity');
  });

  it('still maps leftover sortBy=manual if only projectOrder was written', () => {
    localStorage.setItem(SORT_BY_KEY, 'manual');
    persistProjectOrder('custom');
    expect(loadProjectOrder()).toBe('custom');
    expect(loadSortBy()).toBe('recency');
  });

  it('keeps sortBy=manual when projectOrder write fails so the next launch can retry', () => {
    localStorage.setItem(SORT_BY_KEY, 'manual');
    const originalSetItem = localStorage.setItem.bind(localStorage);
    localStorage.setItem = (key: string, value: string) => {
      if (key === PROJECT_ORDER_KEY) throw new Error('quota');
      originalSetItem(key, value);
    };
    try {
      migrateLegacyManualSort();
    } finally {
      localStorage.setItem = originalSetItem;
    }
    expect(localStorage.getItem(SORT_BY_KEY)).toBe('manual');
    expect(localStorage.getItem(PROJECT_ORDER_KEY)).toBeNull();
    expect(loadProjectOrder()).toBe('custom');
  });
});

describe('snapshotManualProjectOrder', () => {
  it('merges the pre-switch visual order into the full baseline without moving hidden keys', () => {
    expect(
      snapshotManualProjectOrder(['local:b', 'local:a'], ['local:a', 'local:hidden', 'local:b']),
    ).toEqual(['local:b', 'local:hidden', 'local:a']);
  });

  it('falls back to the baseline when there is no visual snapshot', () => {
    expect(snapshotManualProjectOrder([], ['local:a', 'local:b'])).toEqual(['local:a', 'local:b']);
  });
});

describe('taskInfoFields（任务行右侧信息复选）', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it('defaults to time only (project icon is opt-in) when storage is empty', () => {
    expect(loadTaskInfoFields()).toEqual(['time']);
    expect(loadTaskInfoFields('inbox')).toEqual(['time']);
  });

  it('空数组是合法状态（用户显式全不选），不回落默认', () => {
    persistTaskInfoFields([]);
    expect(loadTaskInfoFields()).toEqual([]);
  });

  it('persist → load round-trips all fields and drops illegal / duplicate entries', () => {
    persistTaskInfoFields([
      'pr',
      'worktree',
      'tokens',
      'cost',
      'time',
      'project',
      'projectName',
      'automation',
      'remote',
    ]);
    expect(loadTaskInfoFields()).toEqual([
      'pr',
      'worktree',
      'tokens',
      'cost',
      'time',
      'project',
      'projectName',
      'automation',
      'remote',
    ]);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify(['time', 'bogus', 'time', 42, 'cost']));
    expect(loadTaskInfoFields()).toEqual(['time', 'cost']);
  });

  it('用户在新版本显式选回「时间 + 项目图标」会按 v4 保存，重载后不被当成旧默认迁走', () => {
    persistTaskInfoFields(['time', 'project']);
    expect(JSON.parse(localStorage.getItem(TASK_INFO_KEY) ?? 'null')).toEqual({
      version: 4,
      fields: ['time', 'project'],
    });
    expect(loadTaskInfoFields()).toEqual(['time', 'project']);
    persistTaskInfoFields(['project', 'time'], 'inbox');
    expect(loadTaskInfoFields('inbox')).toEqual(['project', 'time']);
  });

  it('升级迁移：v3 旧默认（时间 + 项目图标，与顺序无关）收敛为新默认，自定义选择完整保留', () => {
    for (const mode of ['tasks', 'inbox'] as const) {
      const key = mode === 'tasks' ? TASK_INFO_KEY : `${TASK_INFO_KEY}.inbox`;
      localStorage.setItem(key, JSON.stringify({ version: 3, fields: ['time', 'project'] }));
      expect(loadTaskInfoFields(mode)).toEqual(['time']);
      localStorage.setItem(key, JSON.stringify({ version: 3, fields: ['project', 'time'] }));
      expect(loadTaskInfoFields(mode)).toEqual(['time']);
    }

    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 3, fields: ['project'] }));
    expect(loadTaskInfoFields()).toEqual(['project']);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 3, fields: ['time', 'project', 'pr'] }));
    expect(loadTaskInfoFields()).toEqual(['time', 'project', 'pr']);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 3, fields: ['time', 'pr'] }));
    expect(loadTaskInfoFields()).toEqual(['time', 'pr']);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 3, fields: [] }));
    expect(loadTaskInfoFields()).toEqual([]);
  });

  it('升级迁移：v2 旧默认集合直接收敛为新默认，显式自定义完整保留', () => {
    localStorage.setItem(
      TASK_INFO_KEY,
      JSON.stringify({ version: 2, fields: ['time', 'harness', 'project', 'teammate'] }),
    );
    expect(loadTaskInfoFields()).toEqual(['time']);
    localStorage.setItem(
      TASK_INFO_KEY,
      JSON.stringify({ version: 2, fields: ['teammate', 'project', 'time', 'harness'] }),
    );
    expect(loadTaskInfoFields()).toEqual(['time']);

    localStorage.setItem(
      TASK_INFO_KEY,
      JSON.stringify({ version: 2, fields: ['pr', 'harness', 'project', 'teammate'] }),
    );
    expect(loadTaskInfoFields()).toEqual(['pr', 'harness', 'project', 'teammate']);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 2, fields: ['time', 'project'] }));
    expect(loadTaskInfoFields()).toEqual(['time', 'project']);

    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 2, fields: [] }));
    expect(loadTaskInfoFields()).toEqual([]);
  });

  it('legacy / v1 存量不再强行补项目图标；标签不再是任务信息项，旧 tags 静默丢弃', () => {
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify(['cost', 'time', 'pr']));
    expect(loadTaskInfoFields()).toEqual(['cost', 'time', 'pr']);
    localStorage.setItem(TASK_INFO_KEY, '[]');
    expect(loadTaskInfoFields()).toEqual([]);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify(['time', 'tags']));
    expect(loadTaskInfoFields()).toEqual(['time']);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 1, fields: ['tags', 'time'] }));
    expect(loadTaskInfoFields()).toEqual(['time']);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 1, fields: ['tags'] }));
    expect(loadTaskInfoFields()).toEqual([]);
  });

  it('falls back to default on broken JSON, unknown version or shape mismatch', () => {
    localStorage.setItem(TASK_INFO_KEY, '{not-json');
    expect(loadTaskInfoFields()).toEqual(['time']);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ fields: ['cost'] }));
    expect(loadTaskInfoFields()).toEqual(['time']);
    localStorage.setItem(TASK_INFO_KEY, JSON.stringify({ version: 5, fields: ['cost'] }));
    expect(loadTaskInfoFields()).toEqual(['time']);
  });

  it('nextTaskInfoAfterToggle toggles membership and allows empty', () => {
    expect(nextTaskInfoAfterToggle(['time'], 'cost')).toEqual(['time', 'cost']);
    expect(nextTaskInfoAfterToggle(['time', 'cost'], 'time')).toEqual(['cost']);
    expect(nextTaskInfoAfterToggle(['cost'], 'cost')).toEqual([]);
    expect(nextTaskInfoAfterToggle([], 'pr')).toEqual(['pr']);
  });
});

// #6615: component remount tests cover valid device preferences; this unit test
// protects the storage boundary against malformed values before mounting React.
describe('deviceGroupCollapsedKeys', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it.each([
    { raw: '{not-json', expected: [] },
    { raw: '{"local":true}', expected: [] },
    { raw: '["local",42,null,"device-1"]', expected: ['local', 'device-1'] },
  ])('safely restores device collapse preferences from $raw', ({ raw, expected }) => {
    localStorage.setItem(DEVICE_GROUP_COLLAPSED_KEY, raw);
    expect([...loadDeviceGroupCollapsedKeys()]).toEqual(expected);
  });
});

describe('dialogueGroupCollapsedKeys（对话组按分组 key 独立折叠）', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it('defaults to empty set when storage is empty', () => {
    expect([...loadDialogueGroupCollapsedKeys()]).toEqual([]);
  });

  it("migrates legacy boolean: 'true' → [DIALOGUE_GROUP_ALL_KEY], 'false' → empty", () => {
    localStorage.setItem(DIALOGUE_GROUP_COLLAPSED_KEY, 'true');
    expect([...loadDialogueGroupCollapsedKeys()]).toEqual([DIALOGUE_GROUP_ALL_KEY]);
    localStorage.setItem(DIALOGUE_GROUP_COLLAPSED_KEY, 'false');
    expect([...loadDialogueGroupCollapsedKeys()]).toEqual([]);
  });

  it('persist → load round-trips per-device keys independently', () => {
    persistDialogueGroupCollapsedKeys(new Set(['local', 'device-1']));
    const keys = loadDialogueGroupCollapsedKeys();
    expect(keys.has('local')).toBe(true);
    expect(keys.has('device-1')).toBe(true);
    expect(keys.has('device-2')).toBe(false);
  });

  it('falls back to empty on broken JSON / shape mismatch and drops non-string entries', () => {
    localStorage.setItem(DIALOGUE_GROUP_COLLAPSED_KEY, '{not-json');
    expect([...loadDialogueGroupCollapsedKeys()]).toEqual([]);
    localStorage.setItem(DIALOGUE_GROUP_COLLAPSED_KEY, JSON.stringify({ all: true }));
    expect([...loadDialogueGroupCollapsedKeys()]).toEqual([]);
    localStorage.setItem(DIALOGUE_GROUP_COLLAPSED_KEY, JSON.stringify(['local', 42, 'device-1']));
    expect([...loadDialogueGroupCollapsedKeys()]).toEqual(['local', 'device-1']);
  });
});

describe('pinnedSectionCollapsed（置顶段收起跨重启保留）', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it('defaults to expanded and restores the last toggle', () => {
    expect(loadPinnedSectionCollapsed()).toBe(false);
    persistPinnedSectionCollapsed(true);
    expect(loadPinnedSectionCollapsed()).toBe(true);
    persistPinnedSectionCollapsed(false);
    expect(loadPinnedSectionCollapsed()).toBe(false);
  });
});

describe('loadManualProjectOrder', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it('defaults to an empty array when storage is empty', () => {
    expect(loadManualProjectOrder(OWNER_ID)).toEqual([]);
  });

  it('returns a cleaned unique order array', () => {
    localStorage.setItem(
      MANUAL_PROJECT_ORDER_KEY,
      JSON.stringify(['local:/b', 42, 'local:/a', 'local:/b', '', null]),
    );
    expect(loadManualProjectOrder(OWNER_ID)).toEqual(['local:/b', 'local:/a']);
  });

  it('falls back to an empty array on broken JSON or shape mismatch', () => {
    localStorage.setItem(MANUAL_PROJECT_ORDER_KEY, '{not-json');
    expect(loadManualProjectOrder(OWNER_ID)).toEqual([]);
    localStorage.setItem(MANUAL_PROJECT_ORDER_KEY, JSON.stringify({ order: ['local:/a'] }));
    expect(loadManualProjectOrder(OWNER_ID)).toEqual([]);
  });
});

/* ============================== persist round-trip ============================== */

describe('persist round-trip', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  it('persistStatus → loadStatus returns the same value', () => {
    persistStatus('archived');
    expect(loadStatus()).toBe('archived');
    persistStatus('all');
    expect(loadStatus()).toBe('all');
    persistStatus('active');
    expect(loadStatus()).toBe('active');
  });

  it("persistProjects('all') → loadProjects() returns 'all'", () => {
    persistProjects('all', OWNER_ID);
    expect(loadProjects(OWNER_ID)).toBe('all');
  });

  it('persistProjects([…]) → loadProjects() returns the array', () => {
    persistProjects(['local:/foo', 'local:/bar'], OWNER_ID);
    expect(loadProjects(OWNER_ID)).toEqual(['local:/foo', 'local:/bar']);
    expect(localStorage.getItem(ownerKey(PROJECTS_KEY))).toBe(
      JSON.stringify(['local:/foo', 'local:/bar']),
    );
    expect(loadProjects('owner-b')).toBe('all');
  });

  it('persistGroupBy → loadGroupBy returns the same value', () => {
    persistGroupBy('flat');
    expect(loadGroupBy()).toBe('flat');
    persistGroupBy('project');
    expect(loadGroupBy()).toBe('project');
  });

  it('persistLastActivity → loadLastActivity returns the same value', () => {
    persistLastActivity('7d');
    expect(loadLastActivity()).toBe('7d');
    persistLastActivity('all');
    expect(loadLastActivity()).toBe('all');
  });

  it('persistSortBy → loadSortBy returns the same value', () => {
    persistSortBy('created');
    expect(loadSortBy()).toBe('created');
    persistSortBy('priority');
    expect(loadSortBy()).toBe('priority');
    persistSortBy('recency');
    expect(loadSortBy()).toBe('recency');
  });

  it('persistManualProjectOrder → loadManualProjectOrder returns the same order', () => {
    persistManualProjectOrder(['local:/b', 'local:/a'], OWNER_ID);
    expect(loadManualProjectOrder(OWNER_ID)).toEqual(['local:/b', 'local:/a']);
    expect(localStorage.getItem(ownerKey(MANUAL_PROJECT_ORDER_KEY))).toBe(
      JSON.stringify(['local:/b', 'local:/a']),
    );
  });
});

/* ============================== nextProjectsAfterToggle ============================== */

describe('nextProjectsAfterToggle', () => {
  it("'all' → toggle one wd → [wd]", () => {
    expect(nextProjectsAfterToggle('all', 'local:/proj-a')).toEqual(['local:/proj-a']);
  });

  it('append new wd to existing array', () => {
    const prev: FilterProjects = ['local:/proj-a'];
    const next = nextProjectsAfterToggle(prev, 'local:/proj-b');
    expect(next).toEqual(['local:/proj-a', 'local:/proj-b']);
  });

  it('removing one of multiple keeps order of the remaining', () => {
    const prev: FilterProjects = ['local:/proj-a', 'local:/proj-b', 'local:/proj-c'];
    expect(nextProjectsAfterToggle(prev, 'local:/proj-b')).toEqual([
      'local:/proj-a',
      'local:/proj-c',
    ]);
  });

  it("removing the last entry falls back to 'all'", () => {
    const prev: FilterProjects = ['local:/proj-a'];
    expect(nextProjectsAfterToggle(prev, 'local:/proj-a')).toBe('all');
  });

  it('does not mutate the input array', () => {
    const prev: FilterProjects = ['local:/proj-a', 'local:/proj-b'];
    const snapshot = [...prev];
    nextProjectsAfterToggle(prev, 'local:/proj-c');
    expect(prev).toEqual(snapshot);
  });

  it('removes every equivalent Windows local key in one toggle', () => {
    const prev: FilterProjects = [
      'local:C:/Workspace/Cindy',
      'local:c:/workspace/cindy',
      'remote:host:C:/Workspace/Cindy',
    ];

    expect(nextProjectsAfterToggle(prev, 'local:c:/WORKSPACE/CINDY', 'win32')).toEqual([
      'remote:host:C:/Workspace/Cindy',
    ]);
    expect(
      nextProjectsAfterToggle(
        ['local:C:/Workspace/Cindy', 'local:c:/workspace/cindy'],
        'local:c:/WORKSPACE/CINDY',
        'win32',
      ),
    ).toBe('all');
  });

  it('toggles the dialogue sentinel without treating it as a project path', () => {
    expect(nextProjectsAfterToggle('all', DIALOGUE_FILTER_KEY)).toEqual([DIALOGUE_FILTER_KEY]);
    expect(nextProjectsAfterToggle([DIALOGUE_FILTER_KEY], 'local:/proj-a')).toEqual([
      DIALOGUE_FILTER_KEY,
      'local:/proj-a',
    ]);
    expect(
      nextProjectsAfterToggle([DIALOGUE_FILTER_KEY, 'local:/proj-a'], DIALOGUE_FILTER_KEY),
    ).toEqual(['local:/proj-a']);
  });
});

describe('includeProjectInFilter', () => {
  it("keeps 'all' unchanged", () => {
    const prev: FilterProjects = 'all';
    expect(includeProjectInFilter(prev, 'local:/a')).toBe(prev);
  });

  it('appends a missing normalized project', () => {
    const prev: FilterProjects = ['local:/b'];
    expect(includeProjectInFilter(prev, '/a')).toEqual(['local:/b', 'local:/a']);
  });

  it('is idempotent when the project is already included', () => {
    const prev: FilterProjects = ['local:/a', 'local:/b'];
    expect(includeProjectInFilter(prev, '/a')).toBe(prev);
  });

  it('treats equivalent Windows local paths as the same filter entry', () => {
    const prev: FilterProjects = ['local:C:/Workspace/Cindy'];
    expect(includeProjectInFilter(prev, 'local:c:/workspace/cindy', 'win32')).toBe(prev);
    expect(nextProjectsAfterToggle(prev, 'local:c:/workspace/cindy', 'win32')).toBe('all');
  });

  it('collapses stored Windows aliases when ensuring the project is included', () => {
    const prev: FilterProjects = [
      'local:C:/Workspace/Cindy',
      'local:c:/workspace/cindy',
      'remote:host:C:/Workspace/Cindy',
    ];

    expect(includeProjectInFilter(prev, 'local:c:/WORKSPACE/CINDY', 'win32')).toEqual([
      'local:C:/Workspace/Cindy',
      'remote:host:C:/Workspace/Cindy',
    ]);
  });
});

describe('projectFilterIncludes', () => {
  it('matches Windows local project keys case-insensitively without folding remote keys', () => {
    const projects = new Set(['local:C:/Workspace/Cindy', 'remote:host:C:/Workspace/Cindy']);

    expect(projectFilterIncludes(projects, 'local:c:/workspace/cindy', 'win32')).toBe(true);
    expect(projectFilterIncludes(projects, 'remote:host:c:/workspace/cindy', 'win32')).toBe(false);
  });
});

describe('removeProjectsFromFilter', () => {
  it("keeps 'all' unchanged", () => {
    const prev: FilterProjects = 'all';
    expect(removeProjectsFromFilter(prev, new Set(['local:/a']), 'linux')).toBe(prev);
  });

  it('removes hidden projects while preserving the remaining order', () => {
    const prev: FilterProjects = ['local:/a', 'local:/b'];
    expect(removeProjectsFromFilter(prev, new Set(['/a']), 'linux')).toEqual(['local:/b']);
  });

  it('matches Windows local paths case-insensitively without folding remote, device, or POSIX keys', () => {
    const prev: FilterProjects = [
      'local:C:/Repo',
      'remote:host-a:C:/Repo',
      'device:device-a:C:/Repo',
      'local:/Users/Lee/Repo',
    ];

    expect(
      removeProjectsFromFilter(
        prev,
        new Set([
          'local:c:/repo',
          'remote:host-a:c:/repo',
          'device:device-a:c:/repo',
          'local:/users/lee/repo',
        ]),
        'win32',
      ),
    ).toEqual(['remote:host-a:C:/Repo', 'device:device-a:C:/Repo', 'local:/Users/Lee/Repo']);
  });

  it('keeps a different-cased POSIX double-slash project in the filter', () => {
    const prev: FilterProjects = ['local://mnt/Repo', 'local://mnt/repo'];

    expect(removeProjectsFromFilter(prev, new Set(['local://mnt/Repo']), 'linux')).toEqual([
      'local://mnt/repo',
    ]);
  });

  it("falls back to 'all' after removing the final explicit project", () => {
    const prev: FilterProjects = ['local:/a'];
    expect(removeProjectsFromFilter(prev, new Set(['local:/a']), 'linux')).toBe('all');
  });

  it('keeps the dialogue sentinel when hidden-project snapshots arrive', () => {
    const prev: FilterProjects = [DIALOGUE_FILTER_KEY, 'local:/a'];
    expect(removeProjectsFromFilter(prev, new Set(['local:/a']), 'linux')).toEqual([
      DIALOGUE_FILTER_KEY,
    ]);
  });

  it('is idempotent for unrelated and repeated hidden snapshots', () => {
    const unrelated: FilterProjects = ['local:/b'];
    expect(removeProjectsFromFilter(unrelated, new Set(['local:/a']), 'linux')).toBe(unrelated);

    const afterFirstRemoval = removeProjectsFromFilter(
      ['local:/a', 'local:/b'],
      new Set(['local:/a']),
      'linux',
    );
    expect(afterFirstRemoval).toEqual(['local:/b']);
    expect(removeProjectsFromFilter(afterFirstRemoval, new Set(['local:/a']), 'linux')).toBe(
      afterFirstRemoval,
    );
  });
});

/* ============================== gcProjectsAgainstActive ============================== */

describe('gcProjectsAgainstActive', () => {
  it("'all' → returns 'all' unchanged", () => {
    const prev: FilterProjects = 'all';
    expect(gcProjectsAgainstActive(prev, ['local:/x'])).toBe(prev);
  });

  it('all entries still active → returns the same reference (no churn)', () => {
    const prev: FilterProjects = ['local:/a', 'local:/b'];
    expect(gcProjectsAgainstActive(prev, ['local:/a', 'local:/b', '/c'])).toBe(prev);
  });

  it('normalizes legacy local project keys while keeping active entries', () => {
    const prev: FilterProjects = ['/a', 'remote:host:/b'];
    expect(gcProjectsAgainstActive(prev, ['local:/a', 'remote:host:/b'])).toEqual([
      'local:/a',
      'remote:host:/b',
    ]);
  });

  it('drops missing entries, keeps remaining', () => {
    const prev: FilterProjects = ['local:/a', 'remote:host:/b', 'local:/c'];
    expect(gcProjectsAgainstActive(prev, ['local:/a', '/c'])).toEqual(['local:/a', 'local:/c']);
  });

  it("after gc empties the array → falls back to 'all'", () => {
    const prev: FilterProjects = ['local:/gone-a', 'local:/gone-b'];
    expect(gcProjectsAgainstActive(prev, ['local:/x', 'local:/y'])).toBe('all');
  });

  it('with empty active list → falls back to "all"', () => {
    const prev: FilterProjects = ['local:/a'];
    expect(gcProjectsAgainstActive(prev, [])).toBe('all');
  });

  it('keeps the dialogue sentinel when GC drops stale projects', () => {
    const prev: FilterProjects = [DIALOGUE_FILTER_KEY, 'local:/gone'];
    expect(gcProjectsAgainstActive(prev, ['local:/a'])).toEqual([DIALOGUE_FILTER_KEY]);
  });

  it('keeps dialogue-only filters even when no projects remain', () => {
    expect(gcProjectsAgainstActive([DIALOGUE_FILTER_KEY], [])).toEqual([DIALOGUE_FILTER_KEY]);
  });

  it('keeps Windows local projects when the active path only differs by case', () => {
    const prev: FilterProjects = ['local:C:/Workspace/Cindy'];
    expect(gcProjectsAgainstActive(prev, ['local:c:/workspace/cindy'], 'win32')).toBe(prev);
  });
});

describe('manual project ordering', () => {
  it('normalizes by removing stale entries and appending new active dirs', () => {
    expect(
      normalizeManualProjectOrder(
        ['local:/b', 'local:/stale', 'local:/a'],
        ['local:/a', 'local:/b', '/c'],
      ),
    ).toEqual(['local:/b', 'local:/a', 'local:/c']);
  });

  it('moves a project before a target', () => {
    expect(
      moveManualProjectOrder(
        ['local:/a', 'local:/b', '/c'],
        ['local:/a', 'local:/b', '/c'],
        'local:/c',
        'local:/a',
        'before',
      ),
    ).toEqual(['local:/c', 'local:/a', 'local:/b']);
  });

  it('moves a project after a target, seeding from active dirs when no order exists', () => {
    expect(
      moveManualProjectOrder([], ['local:/a', 'local:/b', '/c'], 'local:/a', 'local:/c', 'after'),
    ).toEqual(['local:/b', 'local:/c', 'local:/a']);
  });

  it('keeps the order unchanged for an adjacent no-op drop', () => {
    expect(
      moveManualProjectOrder(
        ['local:/a', 'local:/b', '/c'],
        ['local:/a', 'local:/b', '/c'],
        'local:/a',
        'local:/b',
        'before',
      ),
    ).toEqual(['local:/a', 'local:/b', 'local:/c']);
  });
});

describe('mergeVisibleReorder（机器/vendor 过滤下拖拽:可见项原位重排,不可见项保位;置顶 / 项目共用）', () => {
  it('未过滤(可见 == 全量)→ 恒等,等于 visibleNewOrder', () => {
    const full = ['a', 'b', 'c'];
    expect(mergeVisibleReorder(full, ['c', 'a', 'b'])).toEqual(['c', 'a', 'b']);
  });

  it('过滤到 X 机器(可见 a,c;隐藏 b)拖成 [c,a] → b 原位保留', () => {
    // 完整顺序 [a, b, c],可见的是 a 和 c(b 属其它机器,被过滤掉不可见)。
    // 用户把可见段拖成 [c, a]:a 的槽位填 c、c 的槽位填 a,b 不动。
    expect(mergeVisibleReorder(['a', 'b', 'c'], ['c', 'a'])).toEqual(['c', 'b', 'a']);
  });

  it('隐藏项夹在中间也保位(完整 [x1,h,x2],可见 [x1,x2] 拖成 [x2,x1])', () => {
    expect(mergeVisibleReorder(['x1', 'h', 'x2'], ['x2', 'x1'])).toEqual(['x2', 'h', 'x1']);
  });

  it('visibleNewOrder 含新置顶 id(不在完整顺序里)→ 追加末尾', () => {
    expect(mergeVisibleReorder(['a', 'b'], ['b', 'a', 'new'])).toEqual(['b', 'a', 'new']);
  });

  it('空完整顺序 → 直接用 visibleNewOrder(全是新置顶)', () => {
    expect(mergeVisibleReorder([], ['a', 'b'])).toEqual(['a', 'b']);
  });

  it('与 normalizeManualPinnedOrder 串联:过滤拖拽后其它机器置顶项不丢、保位', () => {
    // 全量活跃置顶 = [a(X), b(Y), c(X)];manualOrder 已是 [a,b,c]。过滤到 X 机器,可见 [a,c],
    // 拖成 [c,a]。期望持久化结果仍含 b 且在原位 → [c, b, a],b(其它机器)未丢失、未挪末尾。
    const fullActive = ['a', 'b', 'c'];
    const currentFull = normalizeManualPinnedOrder(['a', 'b', 'c'], fullActive);
    expect(mergeVisibleReorder(currentFull, ['c', 'a'])).toEqual(['c', 'b', 'a']);
  });
});

describe('项目拖拽(机器过滤态):mergeVisibleReorder + normalizeManualProjectOrder 原位保位', () => {
  it('过滤到部分项目拖动时,被过滤掉的项目原位保留,不被甩到末尾(对齐置顶「保留原位」)', () => {
    // 全量项目(交错):p1 · h1 · p2 · h2。h* = 其它机器 / 被过滤,当前不可见。
    const p1 = 'local:/p1';
    const p2 = 'local:/p2';
    const h1 = 'local:/h1';
    const h2 = 'local:/h2';
    const all = [p1, h1, p2, h2];
    const fullOrder = normalizeManualProjectOrder([p1, h1, p2, h2], all);
    // 可见 [p1, p2] 拖成 [p2, p1];h1 / h2 不可见,必须保位(不追加到末尾)。
    const merged = mergeVisibleReorder(fullOrder, [p2, p1]);
    expect(merged).toEqual([p2, h1, p1, h2]);
    // setManualProjectOrder 内部会再归一化一次 → 必须幂等(不追加、不打乱)。
    expect(normalizeManualProjectOrder(merged, all)).toEqual([p2, h1, p1, h2]);
  });

  // 折叠溢出下的项目拖拽：非溢出保持原槽位；溢出时按单次移动插到相邻可见项前后，
  // 防止豁免项拖到头部把原末位可见项推到隐藏项之后，或下拖错提豁免项。
  it.each([
    {
      name: '非溢出态保持隐藏项原槽位',
      full: ['a', 'h', 'b', 'c'],
      before: ['a', 'b', 'c'],
      after: ['c', 'a', 'b'],
      collapsedScope: undefined,
      move: { movedId: 'c', oldIndex: 2, newIndex: 0 },
      expected: ['c', 'h', 'a', 'b'],
    },
    {
      name: '溢出态上拖豁免项到顶部时，原末位可见项留在隐藏项之前',
      full: ['p1', 'p2', 'h1', 'h2', 'p5', 'h3'],
      before: ['p1', 'p2', 'p5'],
      after: ['p5', 'p1', 'p2'],
      collapsedScope: ['p1', 'p2', 'h1', 'h2', 'p5', 'h3'],
      move: { movedId: 'p5', oldIndex: 2, newIndex: 0 },
      expected: ['p5', 'p1', 'p2', 'h1', 'h2', 'h3'],
    },
    {
      name: '溢出态下拖到豁免项之后时，保留范围外项目的槽位',
      full: ['p1', 'p2', 'outside', 'h1', 'h2', 'p5', 'h3'],
      before: ['p1', 'p2', 'p5'],
      after: ['p1', 'p5', 'p2'],
      collapsedScope: ['p1', 'p2', 'h1', 'h2', 'p5', 'h3'],
      move: { movedId: 'p2', oldIndex: 1, newIndex: 2 },
      expected: ['p1', 'h1', 'outside', 'h2', 'p5', 'p2', 'h3'],
    },
    {
      name: '溢出态上拖豁免项到原末位可见项之前（带 move 方向）',
      full: ['p1', 'p2', 'h1', 'h2', 'p5', 'h3'],
      before: ['p1', 'p2', 'p5'],
      after: ['p1', 'p5', 'p2'],
      collapsedScope: ['p1', 'p2', 'h1', 'h2', 'p5', 'h3'],
      move: { movedId: 'p5', oldIndex: 2, newIndex: 1 },
      expected: ['p1', 'p5', 'p2', 'h1', 'h2', 'h3'],
    },
    {
      name: '溢出态缺少 move 参数时自动从前后列表推导单次移动',
      full: ['p1', 'p2', 'p3', 'h1', 'p5'],
      before: ['p1', 'p2', 'p3', 'p5'],
      after: ['p5', 'p1', 'p2', 'p3'],
      collapsedScope: ['p1', 'p2', 'p3', 'h1', 'p5'],
      move: undefined,
      expected: ['p5', 'p1', 'p2', 'p3', 'h1'],
    },
    {
      name: '溢出态含不在全量中的新项时回退到 mergeVisibleReorder',
      full: ['p1', 'p2'],
      before: ['p1', 'p2'],
      after: ['p2', 'p1', 'p3'],
      collapsedScope: ['p1', 'p2', 'p3'],
      move: undefined,
      expected: ['p2', 'p1', 'p3'],
    },
  ])('$name', ({ full, before, after, collapsedScope, move, expected }) => {
    expect(
      applyVisibleProjectReorder(full, before, after, {
        collapsedScope,
        move,
      }),
    ).toEqual(expected);
  });
});

describe('Harness filter persistence', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());

  // A single built-in choice keeps the pre-multi-select storage format, so a preference saved by
  // an older version still loads and an older window still reads what this one saved.
  it.each(['cc', 'codex', 'pi'] as const)('keeps the single built-in choice %s in the legacy format', (vendor) => {
    localStorage.setItem(VENDOR_KEY, vendor);
    expect(loadVendor()).toEqual([vendor]);
    persistVendor([vendor]);
    expect(localStorage.getItem(VENDOR_KEY)).toBe(vendor);
  });

  it('restores several harnesses, including one a plugin provides', () => {
    const selection = ['cc', 'acp-plugin:demo-plugin:engine'];
    persistVendor(selection);
    expect(loadVendor()).toEqual(selection);
    persistVendor('all');
    expect(loadVendor()).toBe('all');
  });

  it('keeps the generic plugin-engine selection saved by #13285', () => {
    localStorage.setItem(VENDOR_KEY, 'acp');
    expect(loadVendor()).toEqual(['acp']);
    const matches = harnessFilterPredicate(loadVendor());
    expect(matches?.({ agentKind: 'acp', providerId: 'acp-plugin:example:engine' })).toBe(true);
    expect(matches?.({ agentKind: 'cc' })).toBe(false);
  });

  it.each([null, 'unknown', '[]', '[1, ""]', '["cc"'])('falls back to all for the stored value %s', (raw) => {
    if (raw !== null) localStorage.setItem(VENDOR_KEY, raw);
    expect(loadVendor()).toBe('all');
  });

  it('returns to all when the last selected harness is unchecked', () => {
    expect(nextVendorAfterToggle('all', 'pi')).toEqual(['pi']);
    expect(nextVendorAfterToggle(['pi'], 'codex')).toEqual(['pi', 'codex']);
    expect(nextVendorAfterToggle(['pi'], 'pi')).toBe('all');
  });

  // Before 2026-11-28 the filter only knew cc / codex / pi: a plugin-harness task could not be
  // selected, and choosing any built-in harness hid every one of them.
  it('matches plugin-harness tasks by their own engine, not by a built-in harness', () => {
    const engineA = { agentKind: 'acp', providerId: 'acp-plugin:demo-plugin:a' };
    const engineB = { agentKind: 'acp', providerId: 'acp-plugin:demo-plugin:b' };
    const claude = { agentKind: 'cc', providerId: 'anthropic' };
    const visible = (selection: FilterVendor) => {
      const matches = harnessFilterPredicate(selection);
      return [engineA, engineB, claude, { agentKind: null }].filter((task) => !matches || matches(task));
    };
    expect(harnessFilterPredicate('all')).toBeNull();
    expect(visible(['cc'])).toEqual([claude, { agentKind: null }]);
    expect(visible([engineA.providerId])).toEqual([engineA]);
    expect(visible(['cc', engineB.providerId])).toEqual([engineB, claude, { agentKind: null }]);
    // A registered project with no task only records the agent kind: any selected plugin harness keeps it.
    expect(harnessFilterPredicate([engineA.providerId])?.({ agentKind: 'acp' })).toBe(true);
    expect(harnessFilterPredicate(['cc'])?.({ agentKind: 'acp' })).toBe(false);
  });
});

describe('creator filter selection and owner persistence', () => {
  beforeEach(() => installMemoryLocalStorage());
  afterEach(() => uninstallLocalStorage());
  it('starts at all, selects one or several, and returns to all when the last choice is removed', () => {
    expect(loadCreators(OWNER_ID)).toBe('all');
    expect(nextCreatorsAfterToggle('all', 'a')).toEqual(['a']);
    expect(nextCreatorsAfterToggle(['a'], 'b')).toEqual(['a', 'b']);
    expect(nextCreatorsAfterToggle(['a', 'b'], 'a')).toEqual(['b']);
    expect(nextCreatorsAfterToggle(['b'], 'b')).toBe('all');
    persistCreators(['a', 'b'], OWNER_ID);
    expect(loadCreators(OWNER_ID)).toEqual(['a', 'b']);
    expect(loadCreators('owner-b')).toBe('all');
    persistCreators('none', OWNER_ID);
    expect(loadCreators(OWNER_ID)).toBe('none');
    expect(nextCreatorsAfterToggle('none', 'a')).toEqual(['a']);
    persistCreators('all', OWNER_ID);
    expect(loadCreators(OWNER_ID)).toBe('all');
  });
  it('recovers from an invalid saved choice', () => {
    localStorage.setItem(ownerKey(CREATORS_KEY), '{');
    expect(loadCreators(OWNER_ID)).toBe('all');
  });
});

/*
 * 测试价值（properties from fix history）
 * - 生产入口与可观察结果：项目筛选 reducer（nextProjectsAfterToggle / includeProjectInFilter /
 *   removeProjectsFromFilter）、手动项目顺序（normalizeManualProjectOrder / moveManualProjectOrder）、
 *   拖拽合并（mergeVisibleReorder / applyVisibleProjectReorder）；用户看到的已筛选项目集合与侧栏
 *   项目行顺序。
 * - Bug／规则依据：897de9031f8（保留 Windows 项目身份）、2ccfd30389b（文件夹选择器恢复已移除项目，
 *   reducer 按比较键折叠 Windows 拼写）、e9208834366（设备分组与折叠溢出下手动排序失效）。
 * - 现有覆盖缺口：样例只覆盖一两种拼写和固定的可见子集；没有任意拼写混合、任意操作序列、
 *   折叠时可见项散布在完整序中的输入。
 * - 最小失败输入：toggle `C:\\Work\\Repo` 后再 toggle `c:/work/repo/`（旧实现留下两条）；
 *   折叠溢出时在 [A,X,B] 只见 [A,B] 拖 B 到 A 前（旧合并把 A 挤过 X）。
 * - tier：unit（纯函数，node 环境）；实测耗时：整文件约 1.5 s。
 */
describe('properties from fix history', () => {
  // Logical projects. Windows paths are case-insensitive local identities; POSIX paths keep case.
  const CANONICAL = ['C:/Work/Repo', 'C:/Work/Other', '/home/u/Repo', '/home/u/repo'] as const;
  const DIALOGUE = CANONICAL.length;
  const spellingArb = (index: number): fc.Arbitrary<string> => {
    if (index === DIALOGUE) return fc.constant(DIALOGUE_FILTER_KEY);
    const path = CANONICAL[index];
    if (!/^[A-Z]:/.test(path)) return fc.boolean().map((slash) => (slash ? `${path}/` : path));
    return fc
      .tuple(
        fc.array(fc.boolean(), { minLength: path.length, maxLength: path.length }),
        fc.array(fc.constantFrom('/', '\\'), { minLength: 4, maxLength: 4 }),
        fc.boolean(),
      )
      .map(([upper, seps, trailing]) => {
        let sepIndex = 0;
        const chars = [...path].map((ch, i) => (ch === '/' ? seps[sepIndex++ % seps.length] : upper[i] ? ch.toUpperCase() : ch.toLowerCase()));
        return chars.join('') + (trailing ? seps[3] : '');
      });
  };
  const projectArb = fc.integer({ min: 0, max: DIALOGUE }).chain((index) => spellingArb(index).map((raw) => ({ index, raw })));
  // Independent identity oracle: which logical project does a stored entry denote?
  const identityOf = (entry: string): number => {
    if (entry === DIALOGUE_FILTER_KEY) return DIALOGUE;
    const path = entry.replace(/^local:/, '').replace(/\\/g, '/').replace(/\/+$/, '');
    const index = CANONICAL.findIndex((canonical) =>
      /^[A-Z]:/.test(canonical) ? canonical.toLowerCase() === path.toLowerCase() : canonical === path);
    if (index < 0) throw new Error(`unexpected entry ${entry}`);
    return index;
  };

  type Op =
    | { kind: 'toggle'; project: { index: number; raw: string } }
    | { kind: 'include'; project: { index: number; raw: string } }
    | { kind: 'remove'; projects: { index: number; raw: string }[] };
  const opArb: fc.Arbitrary<Op> = fc.oneof(
    fc.record({ kind: fc.constant('toggle' as const), project: projectArb }),
    fc.record({ kind: fc.constant('include' as const), project: projectArb }),
    fc.record({ kind: fc.constant('remove' as const), projects: fc.array(projectArb, { maxLength: 2 }) }),
  );

  // 897de9031f8 / 2ccfd30389b: on Windows every spelling of a project is one filter identity.
  it('project filter reducers match a set-of-identities model for any Windows spelling mix', () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constant('all' as const), fc.array(projectArb, { minLength: 1, maxLength: 4 })),
        fc.array(opArb, { maxLength: 8 }),
        (initial, ops) => {
          let filter: FilterProjects = initial === 'all' ? 'all' : initial.map((p) => p.raw);
          let model: number[] | 'all' = initial === 'all' ? 'all' : [...new Set(initial.map((p) => p.index))];
          for (const op of ops) {
            if (op.kind === 'toggle') {
              filter = nextProjectsAfterToggle(filter, op.project.raw, 'win32');
              if (model === 'all') model = [op.project.index];
              else if (model.includes(op.project.index)) {
                model = model.filter((index) => index !== op.project.index);
                if (model.length === 0) model = 'all';
              } else model = [...model, op.project.index];
            } else if (op.kind === 'include') {
              filter = includeProjectInFilter(filter, op.project.raw, 'win32');
              if (model !== 'all' && !model.includes(op.project.index)) model = [...model, op.project.index];
            } else {
              const hidden = op.projects.filter((p) => p.index !== DIALOGUE);
              filter = removeProjectsFromFilter(filter, new Set(op.projects.map((p) => p.raw)), 'win32');
              if (model !== 'all' && hidden.length > 0) {
                const gone = new Set(hidden.map((p) => p.index));
                model = model.filter((index) => !gone.has(index));
                if (model.length === 0) model = 'all';
              }
            }
            if (model === 'all') expect(filter).toBe('all');
            else {
              expect(filter).not.toBe('all');
              // A no-op hide keeps legacy duplicate spellings; the selected identities are what count.
              expect([...new Set((filter as string[]).map(identityOf))]).toEqual(model);
              for (const index of model) {
                const stored = new Set(filter as string[]);
                const probe = index === DIALOGUE ? DIALOGUE_FILTER_KEY : `local:${CANONICAL[index].toLowerCase()}`;
                if (index !== DIALOGUE && !/^[A-Z]:/.test(CANONICAL[index])) continue;
                expect(projectFilterIncludes(stored, probe, 'win32')).toBe(true);
              }
            }
          }
        },
      ),
      { seed: 0x9b01, numRuns: 300 },
    );
  });

  const realProjectArb = projectArb.filter((p) => p.index !== DIALOGUE);

  // 897de9031f8: the manual order holds each active project exactly once, keeps the remembered
  // relative order, appends newcomers, and is idempotent; a move only moves the dragged project.
  it('manual project order normalizes to the active identities and moves only the dragged project', () => {
    fc.assert(
      fc.property(
        fc.array(realProjectArb, { maxLength: 6 }),
        fc.array(realProjectArb, { maxLength: 6 }),
        realProjectArb,
        realProjectArb,
        fc.constantFrom('before' as const, 'after' as const),
        (prev, active, source, target, position) => {
          const normalized = normalizeManualProjectOrder(prev.map((p) => p.raw), active.map((p) => p.raw), 'win32');
          const ids = normalized.map(identityOf);
          const activeIds = [...new Set(active.map((p) => p.index))];
          expect([...ids].sort()).toEqual([...activeIds].sort());
          const remembered = [...new Set(prev.map((p) => p.index))].filter((index) => activeIds.includes(index));
          expect(ids).toEqual([...remembered, ...activeIds.filter((index) => !remembered.includes(index))]);
          expect(normalizeManualProjectOrder(normalized, active.map((p) => p.raw), 'win32')).toEqual(normalized);

          const moved = moveManualProjectOrder(prev.map((p) => p.raw), active.map((p) => p.raw), source.raw, target.raw, position, 'win32');
          const movedIds = moved.map(identityOf);
          if (!ids.includes(source.index) || !ids.includes(target.index) || source.index === target.index) {
            expect(movedIds).toEqual(ids);
            return;
          }
          expect(movedIds.filter((index) => index !== source.index)).toEqual(ids.filter((index) => index !== source.index));
          const delta = position === 'before' ? 1 : -1;
          expect(movedIds.indexOf(source.index) + delta).toBe(movedIds.indexOf(target.index));
        },
      ),
      { seed: 0x9b02, numRuns: 300 },
    );
  });

  // mergeVisibleReorder: hidden entries keep their slots; visible entries appear exactly in the new
  // order (entries new to the order spill past the end).
  it('mergeVisibleReorder keeps hidden slots and fills visible slots in the new order', () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.integer({ min: 0, max: 9 }), { maxLength: 8 }),
        fc.uniqueArray(fc.integer({ min: 0, max: 12 }), { maxLength: 8 }),
        (fullIds, visibleIds) => {
          const full = fullIds.map(String);
          const visibleNew = visibleIds.map(String);
          const merged = mergeVisibleReorder(full, visibleNew);
          const visible = new Set(visibleNew);
          full.forEach((id, i) => {
            if (!visible.has(id)) expect(merged[i]).toBe(id);
          });
          const inFull = new Set(full);
          expect(merged.filter((id) => visible.has(id))).toEqual(visibleNew);
          expect(merged).toHaveLength(full.length + visibleNew.filter((id) => !inFull.has(id)).length);
        },
      ),
      { seed: 0x9b03, numRuns: 300 },
    );
  });

  // e9208834366: with the device section's overflow collapsed, the visible projects are scattered
  // through the section's manual order. A drag moves only the dragged project next to its new
  // visible neighbour; hidden and other-device projects keep their places.
  it('applyVisibleProjectReorder with collapsed overflow moves only the dragged project', () => {
    const scenarioArb = fc
      .uniqueArray(fc.integer({ min: 0, max: 20 }), { minLength: 2, maxLength: 9 })
      .chain((fullIds) =>
        fc.tuple(
          fc.constant(fullIds.map((id) => `p${id}`)),
          fc.array(fc.boolean(), { minLength: fullIds.length, maxLength: fullIds.length }),
          fc.array(fc.boolean(), { minLength: fullIds.length, maxLength: fullIds.length }),
          fc.nat(),
          fc.nat(),
        ),
      )
      .map(([full, inScope, isVisible, from, to]) => {
        const scope = full.filter((_, i) => inScope[i]);
        const visibleBefore = scope.filter((id) => isVisible[full.indexOf(id)]);
        return { full, scope, visibleBefore, from, to };
      })
      .filter(({ visibleBefore }) => visibleBefore.length >= 2)
      .map((scenario) => {
        const oldIndex = scenario.from % scenario.visibleBefore.length;
        let newIndex = scenario.to % (scenario.visibleBefore.length - 1);
        if (newIndex >= oldIndex) newIndex += 1;
        const visibleNew = scenario.visibleBefore.slice();
        const [movedId] = visibleNew.splice(oldIndex, 1);
        visibleNew.splice(newIndex, 0, movedId);
        return { ...scenario, movedId, oldIndex, newIndex, visibleNew };
      });
    fc.assert(
      fc.property(scenarioArb, ({ full, scope, visibleBefore, visibleNew, movedId, oldIndex, newIndex }) => {
        const result = applyVisibleProjectReorder(full, visibleBefore, visibleNew, {
          collapsedScope: scope,
          move: { movedId, oldIndex, newIndex },
        });
        const inScope = new Set(scope);
        full.forEach((id, i) => {
          if (!inScope.has(id)) expect(result[i]).toBe(id);
        });
        const scopedAfter = result.filter((id) => inScope.has(id));
        expect(scopedAfter.filter((id) => id !== movedId)).toEqual(scope.filter((id) => id !== movedId));
        if (newIndex < oldIndex) {
          expect(scopedAfter.indexOf(movedId) + 1).toBe(scopedAfter.indexOf(visibleNew[newIndex + 1]));
        } else {
          expect(scopedAfter.indexOf(movedId) - 1).toBe(scopedAfter.indexOf(visibleNew[newIndex - 1]));
        }
      }),
      { seed: 0x9b04, numRuns: 300 },
    );
  });
});
