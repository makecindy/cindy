import { describe, expect, it, vi } from 'vitest';

import { HOOK_WORKSPACE_ALIAS_RE } from '../../../shared/hookControlIpc';
import {
  lookupWorkspaces,
  planProjectWorkspaces,
  retiredAliasPairs,
} from '../projectWorkspaces';
import { createProjectWorkspaceSync, type ProjectCatalogSnapshot } from '../projectWorkspaceSync';
import type { SlackHookConfigState, SlackHookStore } from '../store';

const plan = (
  current: Record<string, string>,
  projects: Array<{ path: string; name: string }>,
  retired: Record<string, string> = {},
) => planProjectWorkspaces({ current, retired, projects, platform: 'darwin' });

describe('planProjectWorkspaces', () => {
  it('清单就是侧栏项目: 名称用侧栏的名字(可以是中文), 顺序按最近使用', () => {
    const result = plan({}, [
      { path: '/code/周报', name: '周报整理' },
      { path: '/code/cindy', name: 'cindy' },
    ]);
    expect(Object.entries(result.workspaces)).toEqual([
      ['周报整理', '/code/周报'],
      ['cindy', '/code/cindy'],
    ]);
    expect(result.renames).toEqual([]);
    expect(result.mappingChanged).toBe(true);
    for (const name of Object.keys(result.workspaces)) expect(name).toMatch(HOOK_WORKSPACE_ALIAS_RE);
  });

  it('升级前手填的别名改成侧栏名字, 旧别名留作查找; 再跑一次不再变化', () => {
    const first = plan({ xdmaker: '/code/cindy' }, [{ path: '/code/cindy', name: 'cindy' }]);
    expect(first.workspaces).toEqual({ cindy: '/code/cindy' });
    expect(first.retired).toEqual({ xdmaker: '/code/cindy' });
    expect(first.renames).toEqual([{ from: 'xdmaker', to: 'cindy' }]);

    const second = plan(first.workspaces, [{ path: '/code/cindy', name: 'cindy' }], first.retired);
    expect(second.changed).toBe(false);
    expect(second.renames).toEqual([]);
    expect(Object.entries(lookupWorkspaces(second.workspaces, second.retired))).toEqual([
      ['cindy', '/code/cindy'],
      ['xdmaker', '/code/cindy'],
    ]);
    expect(retiredAliasPairs(second.workspaces, second.retired, 'darwin')).toEqual([
      { from: 'xdmaker', to: 'cindy' },
    ]);
  });

  it('同一个目录的多个旧别名都记成改名', () => {
    const result = plan({ a1: '/code/cindy', a2: '/code/cindy' }, [{ path: '/code/cindy', name: 'cindy' }]);
    expect(result.workspaces).toEqual({ cindy: '/code/cindy' });
    expect(result.renames).toEqual([
      { from: 'a1', to: 'cindy' },
      { from: 'a2', to: 'cindy' },
    ]);
    expect(result.retired).toEqual({ a1: '/code/cindy', a2: '/code/cindy' });
  });

  it('侧栏里改名: 名称跟着改; 新来的同名项目不抢走旧项目的名字', () => {
    const renamed = plan({ cindy: '/code/cindy' }, [{ path: '/code/cindy', name: '主仓库' }]);
    expect(renamed.workspaces).toEqual({ 主仓库: '/code/cindy' });
    expect(renamed.retired).toEqual({ cindy: '/code/cindy' });

    const collided = plan({ app: '/a/app' }, [
      { path: '/b/app', name: 'app' },
      { path: '/a/app', name: 'app' },
    ]);
    expect(collided.workspaces).toEqual({ 'b/app': '/b/app', app: '/a/app' });
    expect(collided.renames).toEqual([]);
  });

  it('同名且上级目录也相同时用序号; 保留名与像路径的名字不直接用', () => {
    const result = plan({}, [
      { path: '/a/x/app', name: '报表' },
      { path: '/b/x/app2', name: '报表' },
      { path: '/c/chat', name: 'chat' },
      { path: '/d/e', name: '/etc/passwd' },
    ]);
    expect(Object.keys(result.workspaces)).toEqual(['报表', 'x/报表', 'c/chat', 'etc/passwd']);
    const again = plan(result.workspaces, [
      { path: '/a/x/app', name: '报表' },
      { path: '/b/x/app2', name: '报表' },
      { path: '/z/x/app3', name: '报表' },
    ]);
    expect(Object.keys(again.workspaces)).toEqual(['报表', 'x/报表', '报表 2']);
  });

  it('还指着某个项目的旧名称不让给别的项目; 项目自己可以改回原名', () => {
    const sameRun = plan({ app: '/a/app' }, [
      { path: '/a/app', name: 'main' },
      { path: '/b/app', name: 'app' },
    ]);
    expect(sameRun.workspaces).toEqual({ main: '/a/app', 'b/app': '/b/app' });
    expect(sameRun.retired).toEqual({ app: '/a/app' });

    const later = plan(
      { main: '/a/app' },
      [
        { path: '/a/app', name: 'main' },
        { path: '/c/x', name: 'app' },
      ],
      { app: '/a/app' },
    );
    expect(later.workspaces).toEqual({ main: '/a/app', 'c/app': '/c/x' });
    expect(lookupWorkspaces(later.workspaces, later.retired).app).toBe('/a/app');

    const back = plan({ main: '/a/app' }, [{ path: '/a/app', name: 'app' }], { app: '/a/app' });
    expect(back.workspaces).toEqual({ app: '/a/app' });
    expect(back.retired).toEqual({ main: '/a/app' });
  });

  it('项目再多也全部进清单, 名称不随使用顺序变更归属; 旧名称不按条数丢弃', () => {
    const filler = Array.from({ length: 64 }, (_, index) => ({ path: `/f/p${index}`, name: `p${index}` }));
    const old = { path: '/a/app', name: 'app' };
    const result = plan({ app: '/a/app' }, [{ path: '/b/app', name: 'app' }, ...filler, old]);
    expect(Object.keys(result.workspaces)).toHaveLength(66);
    expect(result.workspaces.app).toBe('/a/app');
    expect(result.workspaces['b/app']).toBe('/b/app');
    expect(result.retired).toEqual({});

    const many = Object.fromEntries(Array.from({ length: 70 }, (_, index) => [`old${index}`, '/a/app']));
    const kept = plan({ app: '/a/app' }, [old, { path: '/c/x', name: 'old0' }], many);
    expect(Object.keys(kept.retired)).toHaveLength(70);
    expect(kept.workspaces['c/old0']).toBe('/c/x');
  });

  it('纯数字的项目名不当现用名称, 清单顺序不被打乱', () => {
    const result = plan({ '123': '/work/123' }, [
      { path: '/code/recent', name: 'recent' },
      { path: '/work/123', name: '123' },
    ]);
    expect(Object.keys(result.workspaces)).toEqual(['recent', 'work/123']);
    expect(result.retired).toEqual({ '123': '/work/123' });
  });

  it('纯数字的旧名称照样能找到目录', () => {
    const result = plan({ '2025': '/code/reports' }, [{ path: '/code/reports', name: 'reports' }]);
    expect(lookupWorkspaces(result.workspaces, result.retired)).toEqual({
      '2025': '/code/reports',
      reports: '/code/reports',
    });
  });

  it('侧栏里移除的项目退出清单, 它的旧名称一并丢掉; 只换顺序不算名称变化', () => {
    const removed = plan(
      { cindy: '/code/cindy', docs: '/code/docs' },
      [{ path: '/code/docs', name: 'docs' }],
      { xdmaker: '/code/cindy' },
    );
    expect(removed.workspaces).toEqual({ docs: '/code/docs' });
    expect(removed.retired).toEqual({});
    expect(removed.mappingChanged).toBe(true);

    const reordered = plan({ a: '/a', b: '/b' }, [
      { path: '/b', name: 'b' },
      { path: '/a', name: 'a' },
    ]);
    expect(reordered.changed).toBe(true);
    expect(reordered.mappingChanged).toBe(false);

    const many = Array.from({ length: 30 }, (_, index) => ({ path: `/p/${index}`, name: `p${index}` }));
    const before = plan({}, many).workspaces;
    const promoted = plan(before, [many[29]!, ...many.slice(0, 29)]);
    expect(promoted.mappingChanged).toBe(true);
  });
});

function memoryStore(initial: Partial<SlackHookConfigState>) {
  let state = { workspaces: {}, ...initial } as SlackHookConfigState;
  const store = {
    get: () => state,
    applyProjectWorkspaces: (next: {
      workspaces: Record<string, string>; retired: Record<string, string>; removed?: Record<string, string>;
    }) => {
      state = {
        ...state, workspaces: next.workspaces, retiredWorkspaces: next.retired,
        ...(next.removed ? { removedProjects: next.removed } : {}),
      };
      return state;
    },
    markProjectCatalogMigrated: () => {
      state = { ...state, projectCatalogMigrated: true };
      return state;
    },
  } as unknown as SlackHookStore;
  return { store, state: () => state };
}

describe('createProjectWorkspaceSync', () => {
  it('写租约失效时返回原错误，并继续处理队列中的后续同步', async () => {
    const mem = memoryStore({ projectCatalogMigrated: true });
    const reading = Promise.withResolvers<void>();
    const catalogReady = Promise.withResolvers<ProjectCatalogSnapshot>();
    const admissionLost = new Error('Writer admission lost');
    const onSynced = vi.fn();
    const warn = vi.fn();
    let admitted = true;
    const sync = createProjectWorkspaceSync({
      getStore: () => mem.store,
      loadCatalog: async () => {
        reading.resolve();
        return catalogReady.promise;
      },
      registerDirectory: async () => {},
      onSynced,
      log: { warn },
    });
    const first = sync.run(() => { if (!admitted) throw admissionLost; });
    const failure = expect(first).rejects.toBe(admissionLost);
    await reading.promise;
    admitted = false;
    catalogReady.resolve({ projects: [{ path: '/code/cindy', name: 'cindy' }], isCurrent: () => true, isRemoved: () => false, isRegistered: () => false });
    await failure;
    expect(mem.state().workspaces).toEqual({});
    expect(onSynced).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    await sync.run();
    expect(mem.state().workspaces).toEqual({ cindy: '/code/cindy' });
    expect(onSynced).toHaveBeenCalledOnce();
  });

  it('升级后第一次: 把手动配置过的目录登记成项目, 之后只按项目列表整理', async () => {
    const mem = memoryStore({ workspaces: { xdmaker: '/code/cindy' } });
    const registered: string[] = [];
    const catalog: ProjectCatalogSnapshot = {
      projects: [],
      isCurrent: () => true,
      isRemoved: () => false, isRegistered: () => false,
    };
    const onSynced = vi.fn();
    const sync = createProjectWorkspaceSync({
      getStore: () => mem.store,
      loadCatalog: async () => catalog,
      registerDirectory: async (directory) => {
        registered.push(directory);
        catalog.projects = [{ path: directory, name: 'cindy' }];
      },
      onSynced,
      log: { warn: () => {} },
    });

    await sync.run();
    expect(registered).toEqual(['/code/cindy']);
    expect(mem.state()).toMatchObject({
      projectCatalogMigrated: true,
      workspaces: { cindy: '/code/cindy' },
      retiredWorkspaces: { xdmaker: '/code/cindy' },
    });
    expect(onSynced).toHaveBeenLastCalledWith({ changed: true, mappingChanged: true, releasedNames: [] });

    await sync.run();
    expect(registered).toEqual(['/code/cindy']);
    expect(onSynced).toHaveBeenLastCalledWith({ changed: false, mappingChanged: false, releasedNames: [] });
  });

  it('项目移除或名称转给别的目录时, 把这些名称报给调用方去清配置', async () => {
    const mem = memoryStore({
      projectCatalogMigrated: true,
      workspaces: { app: '/code/app', docs: '/code/docs' },
      retiredWorkspaces: { 'old-app': '/code/app' },
    });
    const onSynced = vi.fn();
    const sync = createProjectWorkspaceSync({
      getStore: () => mem.store,
      loadCatalog: async () => ({
        projects: [
          { path: '/code/docs', name: 'docs' },
          { path: '/work/app', name: 'app' },
        ],
        isCurrent: () => true,
        isRemoved: () => false, isRegistered: () => false,
      }),
      registerDirectory: async () => {},
      onSynced,
      log: { warn: () => {} },
    });

    await sync.run();
    expect(mem.state().workspaces).toMatchObject({ app: '/work/app', docs: '/code/docs' });
    const released = onSynced.mock.lastCall?.[0].releasedNames as string[];
    expect([...released].sort()).toEqual(['app', 'old-app']);
  });

  it('升级迁移有目录没登记上: 原清单不动、不记成已迁移, 下次整理重试', async () => {
    const mem = memoryStore({ workspaces: { xdmaker: '/code/cindy' } });
    const catalog: ProjectCatalogSnapshot = { projects: [], isCurrent: () => true, isRemoved: () => false, isRegistered: () => false };
    let attempts = 0;
    const onSynced = vi.fn();
    const sync = createProjectWorkspaceSync({
      getStore: () => mem.store,
      loadCatalog: async () => catalog,
      registerDirectory: async (directory) => {
        attempts += 1;
        if (attempts === 1) throw new Error('INTERNAL: write failed');
        catalog.projects = [{ path: directory, name: 'cindy' }];
      },
      onSynced,
      log: { warn: () => {} },
    });

    await sync.run();
    expect(mem.state().workspaces).toEqual({ xdmaker: '/code/cindy' });
    expect(mem.state().projectCatalogMigrated).toBeUndefined();
    expect(onSynced).not.toHaveBeenCalled();

    await sync.run();
    expect(mem.state()).toMatchObject({
      projectCatalogMigrated: true,
      workspaces: { cindy: '/code/cindy' },
    });
  });

  it('升级迁移途中换了账号: 立刻停下, 剩下的目录不再登记', async () => {
    const mem = memoryStore({ workspaces: { a: '/code/a', b: '/code/b' } });
    let current = true;
    const registered: string[] = [];
    const sync = createProjectWorkspaceSync({
      getStore: () => mem.store,
      loadCatalog: async () => ({ projects: [], isCurrent: () => current, isRemoved: () => false, isRegistered: () => false }),
      registerDirectory: async (directory) => {
        registered.push(directory);
        current = false;
      },
      onSynced: vi.fn(),
      log: { warn: () => {} },
    });

    await sync.run();
    expect(registered).toEqual(['/code/a']);
    expect(mem.state().projectCatalogMigrated).toBeUndefined();
  });

  it('项目存储没就绪或读取期间换了账号: 不动现有清单, 也不记成已迁移', async () => {
    const mem = memoryStore({ workspaces: { cindy: '/code/cindy' } });
    let snapshot: ProjectCatalogSnapshot | null = null;
    const onSynced = vi.fn();
    const sync = createProjectWorkspaceSync({
      getStore: () => mem.store,
      loadCatalog: async () => snapshot,
      registerDirectory: async () => {},
      onSynced,
      log: { warn: () => {} },
    });

    await sync.run();
    snapshot = { projects: [], isCurrent: () => false, isRemoved: () => false, isRegistered: () => false };
    await sync.run();

    expect(mem.state().workspaces).toEqual({ cindy: '/code/cindy' });
    expect(mem.state().projectCatalogMigrated).toBeUndefined();
    expect(onSynced).not.toHaveBeenCalled();
  });

  function removalFixture(initial: Partial<SlackHookConfigState>, projects: ProjectCatalogSnapshot['projects']) {
    const mem = memoryStore({ projectCatalogMigrated: true, ...initial });
    const catalog = { projects, hidden: new Set<string>() };
    const onSynced = vi.fn();
    const sync = createProjectWorkspaceSync({
      getStore: () => mem.store,
      loadCatalog: async () => ({
        projects: catalog.projects.filter((project) => !catalog.hidden.has(project.path)),
        isCurrent: () => true,
        isRemoved: (directory) => catalog.hidden.has(directory),
        isRegistered: (directory) => catalog.projects.some((project) => project.path === directory),
      }),
      registerDirectory: async () => {},
      onSynced,
      log: { warn: () => {} },
    });
    const released = () => onSynced.mock.calls.flatMap(([result]) => result.releasedNames as string[]);
    return { mem, sync, catalog, onSynced, released };
  }

  it('从 IM 移除后再整理也不回来, 名称与配置留给原项目, 加回时沿用原名', async () => {
    const buddy = '/profile/bots/bot_1/workspace';
    const f = removalFixture({ workspaces: { 'app 2': '/b/x/app', docs: '/docs', 'Buddy A': buddy } }, [
      { path: '/b/x/app', name: 'app' },
      { path: '/docs', name: 'docs' },
      { path: buddy, name: 'Buddy A' },
    ]);
    await f.sync.setProjectRemoved('/b/x/app', true);
    await f.sync.setProjectRemoved(buddy, true);
    expect(f.mem.state().workspaces).toEqual({ docs: '/docs' });
    expect(f.mem.state().removedProjects).toEqual({ 'app 2': '/b/x/app', 'Buddy A': buddy });
    expect(f.onSynced).toHaveBeenLastCalledWith({ changed: true, mappingChanged: true, releasedNames: [] });

    f.catalog.projects = [...f.catalog.projects, { path: '/other', name: 'Buddy A' }];
    await f.sync.run();
    expect(f.mem.state().workspaces['Buddy A']).toBeUndefined();
    expect(Object.values(f.mem.state().workspaces).sort()).toEqual(['/docs', '/other']);

    await f.sync.setProjectRemoved('/b/x/app', false);
    await f.sync.setProjectRemoved(buddy, false);
    expect(f.mem.state().workspaces).toMatchObject({ 'app 2': '/b/x/app', 'Buddy A': buddy });
    expect(f.mem.state().removedProjects).toEqual({});
    expect(f.released()).toEqual([]);
  });

  it('移除期间改了名: 加回时用新名称, 旧名称记成改名以便配置跟过去', async () => {
    const f = removalFixture({ workspaces: { cindy: '/code/cindy' } }, [{ path: '/code/cindy', name: 'cindy' }]);
    await f.sync.setProjectRemoved('/code/cindy', true);
    f.catalog.projects = [{ path: '/code/cindy', name: '主仓库' }];
    await f.sync.setProjectRemoved('/code/cindy', false);
    expect(f.mem.state()).toMatchObject({
      workspaces: { 主仓库: '/code/cindy' }, retiredWorkspaces: { cindy: '/code/cindy' }, removedProjects: {},
    });
    expect(f.released()).toEqual([]);
  });

  it('侧栏隐藏后再显示仍保持移除; 目录不再登记时才忘掉它并清配置', async () => {
    const f = removalFixture({ workspaces: { app: '/app' } }, [{ path: '/app', name: 'app' }]);
    await f.sync.setProjectRemoved('/app', true);
    f.catalog.hidden.add('/app');
    await f.sync.run();
    f.catalog.hidden.clear();
    await f.sync.run();
    expect(f.mem.state()).toMatchObject({ workspaces: {}, removedProjects: { app: '/app' } });

    f.catalog.hidden.add('/app');
    f.catalog.projects = [];
    await f.sync.run();
    expect(f.mem.state().removedProjects).toEqual({});
    expect(f.released()).toEqual(['app']);
  });

  it('同一目录有多个旧别名: 先并成一个名称并搬走配置, 再移除', async () => {
    const f = removalFixture({ workspaces: { first: '/app', restricted: '/app' } }, [{ path: '/app', name: 'app' }]);
    const retired: unknown[] = [];
    f.onSynced.mockImplementation(() => { retired.push(f.mem.state().retiredWorkspaces); });
    await f.sync.setProjectRemoved('/app', true);
    expect(retired[0]).toEqual({ first: '/app', restricted: '/app' });
    expect(f.onSynced.mock.calls[0]![0].releasedNames).toEqual([]);
    expect(f.mem.state()).toMatchObject({ workspaces: {}, removedProjects: { app: '/app' } });
  });

  it('排队期间换了账号: 移除报错, 新账号里同一个目录不受影响', async () => {
    const f = removalFixture({ workspaces: { app: '/app' } }, [{ path: '/app', name: 'app' }]);
    let owner = 'a';
    const pending = f.sync.setProjectRemoved('/app', true, () => { if (owner !== 'a') throw new Error('owner changed'); });
    owner = 'b';
    await expect(pending).rejects.toThrow('owner changed');
    expect(f.mem.state().workspaces).toEqual({ app: '/app' });
  });

  it('移除途中项目被侧栏隐藏: 报错而不是假装已移除; 已移除的再移除一次仍算成功', async () => {
    const f = removalFixture({ workspaces: { app: '/app', docs: '/docs' } }, [
      { path: '/app', name: 'app' }, { path: '/docs', name: 'docs' },
    ]);
    f.catalog.hidden.add('/app');
    await expect(f.sync.setProjectRemoved('/app', true)).rejects.toThrow('no longer available');
    expect(f.mem.state().removedProjects ?? {}).toEqual({});

    await f.sync.setProjectRemoved('/docs', true);
    await f.sync.setProjectRemoved('/docs', true);
    expect(f.mem.state().removedProjects).toEqual({ docs: '/docs' });
  });

  it('项目列表没就绪时移除报错, 不假装成功', async () => {
    const mem = memoryStore({ projectCatalogMigrated: true, workspaces: { app: '/app' } });
    const sync = createProjectWorkspaceSync({
      getStore: () => mem.store, loadCatalog: async () => null, registerDirectory: async () => {}, onSynced: vi.fn(),
      log: { warn: () => {} },
    });
    await expect(sync.setProjectRemoved('/app', true)).rejects.toThrow('not ready');
    expect(mem.state().workspaces).toEqual({ app: '/app' });
  });
});
