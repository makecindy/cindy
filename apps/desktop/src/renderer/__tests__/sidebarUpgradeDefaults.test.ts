import { loadSidebarMainViewMode } from '@/hooks/useSidebarCardMode';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  loadGroupBy,
  loadGroupDevice,
  loadGroupDialogue,
  loadSortBy,
  loadTaskInfoFields,
  GROUP_DIALOGUE_KEY,
} from '@/features/cc-agent/hooks/helpers/sidebarFilterCore';
import {
  getSidebarInstallVintage,
  __testing as vintageTesting,
} from '@/features/cc-agent/lib/sidebarInstallVintage';

function installMemoryLocalStorage(): Map<string, string> {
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
    key(idx: number) {
      return Array.from(store.keys())[idx] ?? null;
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

describe('侧边栏升级兼容性:默认配置', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    vintageTesting.resetMemo();
  });
  afterEach(() => {
    uninstallLocalStorage();
    vintageTesting.resetMemo();
  });

  it('新用户默认:项目 + 设备 + 对话三层分组,按时间排序,任务信息默认显示未合入和时间', () => {
    expect(loadGroupBy()).toBe('project');
    expect(loadGroupDevice()).toBe(true);
    expect(loadGroupDialogue()).toBe(true);
    expect(loadSortBy()).toBe('recency');
    expect(loadTaskInfoFields()).toEqual(['unmerged', 'time']);
  });

  it('分组默认不分老新:老安装拿到同一套分组默认', () => {
    localStorage.setItem('cc-agent.lastChatView.v1', '{"kind":"new"}');
    expect(getSidebarInstallVintage()).toBe('legacy');
    expect(loadGroupBy()).toBe('project');
    expect(loadGroupDevice()).toBe(true);
    expect(loadGroupDialogue()).toBe(true);
  });

  it('对话归组仍可显式关闭(默认翻转后 false 必须仍被尊重)', () => {
    localStorage.setItem(GROUP_DIALOGUE_KEY, 'false');
    expect(loadGroupDialogue()).toBe(false);
  });
});

describe('sidebarInstallVintage:老安装识别', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    vintageTesting.resetMemo();
  });
  afterEach(() => {
    uninstallLocalStorage();
    vintageTesting.resetMemo();
  });

  it('空 localStorage = 全新安装', () => {
    expect(getSidebarInstallVintage()).toBe('fresh');
  });

  it.each(vintageTesting.LEGACY_USAGE_KEYS)('任一旧版使用痕迹即判为老安装:%s', (key) => {
    localStorage.setItem(key, 'x');
    expect(getSidebarInstallVintage()).toBe('legacy');
  });

  it('owner-scoped 后缀的痕迹同样命中(前缀匹配,格式对齐 sidebarOwnerStorageKey)', () => {
    localStorage.setItem('cc-agent.sidebar.collapsedProjects.owner.owner-1', '[]');
    expect(getSidebarInstallVintage()).toBe('legacy');
  });

  it('新装首帧建账写入的 claim key(捕获值全 null)不构成旧版痕迹', () => {
    localStorage.setItem(
      vintageTesting.OWNER_CLAIM_KEY,
      JSON.stringify({
        version: 1,
        ownerId: 'owner-1',
        legacy: {
          schemaVersion: 1,
          values: {
            'cc-agent.sidebar.filter.projects': null,
            'cc-agent.sidebar.pinnedSessionOrder': null,
          },
        },
      }),
    );
    expect(getSidebarInstallVintage()).toBe('fresh');
  });

  it('claim 信封捕获到非空旧数据 = 老安装', () => {
    localStorage.setItem(
      vintageTesting.OWNER_CLAIM_KEY,
      JSON.stringify({
        version: 1,
        ownerId: 'owner-1',
        legacy: {
          schemaVersion: 1,
          values: { 'cc-agent.sidebar.filter.projects': '["/repo"]' },
        },
      }),
    );
    expect(getSidebarInstallVintage()).toBe('legacy');
  });

  it('bare v1 形态的 claim(未发布中间版本的占位,生产形态见 parseClaimState)= 老安装', () => {
    localStorage.setItem(
      vintageTesting.OWNER_CLAIM_KEY,
      JSON.stringify({ version: 1, ownerId: 'owner-1' }),
    );
    expect(getSidebarInstallVintage()).toBe('legacy');
  });

  it.each([
    ['裸字符串', 'owner-1'],
    ['损坏 JSON', '{oops'],
    ['非对象字面量', '42'],
    ['缺 ownerId 的残缺对象', JSON.stringify({ version: 1 })],
  ])('malformed claim 不构成痕迹(%s → fresh)', (_label, raw) => {
    localStorage.setItem(vintageTesting.OWNER_CLAIM_KEY, raw);
    expect(getSidebarInstallVintage()).toBe('fresh');
  });

  it('其它以痕迹键为前缀但非 owner-scoped 的键不误判', () => {
    localStorage.setItem('cc-agent.sidebar.collapsedProjectsSomethingElse', 'x');
    expect(getSidebarInstallVintage()).toBe('fresh');
  });

  it('判定固化后不再随新出现的痕迹翻转(避免默认值中途漂移)', () => {
    expect(getSidebarInstallVintage()).toBe('fresh');
    expect(localStorage.getItem(vintageTesting.INSTALL_VINTAGE_KEY)).toBe('fresh');
    localStorage.setItem('cc-agent.lastChatView.v1', '{"kind":"new"}');
    vintageTesting.resetMemo();
    expect(getSidebarInstallVintage()).toBe('fresh');
  });

  it('localStorage 不可用时按 fresh 兜底,不抛错', () => {
    uninstallLocalStorage();
    expect(getSidebarInstallVintage()).toBe('fresh');
  });
});

describe('显示模式:唯一按安装新旧分叉的默认', () => {
  beforeEach(() => {
    installMemoryLocalStorage();
    vintageTesting.resetMemo();
  });
  afterEach(() => {
    uninstallLocalStorage();
    vintageTesting.resetMemo();
  });

  it('全新安装 → 列表视图', () => {
    expect(loadSidebarMainViewMode()).toBe('list');
  });

  it('从没动过显示模式的老用户 → 文字视图(本次兼容性的核心用例)', () => {
    localStorage.setItem('cc-agent.lastChatView.v1', '{"kind":"new"}');
    expect(loadSidebarMainViewMode()).toBe('text');
  });

  it('老用户显式设过 cardMode:仍按旧值迁移,不受安装新旧影响', () => {
    localStorage.setItem('cc-agent.lastChatView.v1', '{"kind":"new"}');
    localStorage.setItem('sidebar.cardMode', 'card');
    expect(loadSidebarMainViewMode()).toBe('list');
  });

  it('显式设过主列表模式时,安装新旧不参与判定', () => {
    localStorage.setItem('cc-agent.lastChatView.v1', '{"kind":"new"}');
    localStorage.setItem('sidebar.mainListMode', 'list');
    expect(loadSidebarMainViewMode()).toBe('list');
  });

  it('收件箱有独立默认值,普通列表继续读取旧偏好', () => {
    localStorage.setItem('sidebar.mainListMode', 'text');
    expect(loadSidebarMainViewMode('inbox')).toBe('list');
    expect(loadSidebarMainViewMode('tasks')).toBe('text');
  });
});
