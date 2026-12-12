// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { GhostManifest, InstalledGhost } from '../../../shared/ghost';
import {
  __resetGlobalTabsForTest,
  getGlobalTabs,
  removeGlobalTab,
  type PluginViewTabState,
} from '../../features/right-sidebar/globalTabs';
import { pickGhostPanelMediaUri, syncGhostPanelRegistrations } from '../ghostPanels';
import { __resetTabGroupsForTest, getTabGroup } from '../../features/right-sidebar/tabGroups';

function ghost(
  id: string,
  opts: {
    enabled?: boolean;
    panel?: Partial<GhostManifest['panel']> | null;
    mainView?: boolean;
  } = {},
): InstalledGhost {
  const manifest: GhostManifest = {
    schemaVersion: 2,
    id,
    name: id,
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    ...(opts.panel === null
      ? {}
      : { panel: { html: 'panel.html', title: `${id} panel`, ...(opts.panel ?? {}) } }),
    ...(opts.mainView ? { mainView: { html: 'main-view.html', title: `${id} view` } } : {}),
  } as GhostManifest;
  return {
    manifest,
    dir: `/fake/${id}`,
    enabled: opts.enabled ?? true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
  } as InstalledGhost;
}

const instanceIds = () =>
  getGlobalTabs().map((tab) => (tab.state as PluginViewTabState).instanceId);

beforeEach(() => {
  window.localStorage.clear();
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
});

afterEach(() => {
  __resetGlobalTabsForTest();
  __resetTabGroupsForTest();
  window.localStorage.clear();
});

describe('syncGhostPanelRegistrations · 停靠面板插件自动成为右侧栏全局页签', () => {
  it('声明停靠面板的已启用插件自动加入;tab 形态、无面板、仅 mainView 的插件不自动加', () => {
    syncGhostPanelRegistrations([
      ghost('docked-panel'),
      ghost('tabbed-panel', { panel: { position: 'tab' } }),
      ghost('tool-only', { panel: null }),
      ghost('view-only', { panel: null, mainView: true }),
    ]);
    expect(instanceIds()).toEqual(['docked-panel']);
    expect(getTabGroup('g_docked-panel')).toBe('left');
    syncGhostPanelRegistrations([ghost('docked-panel')]);
    expect(instanceIds()).toEqual(['docked-panel']);
  });

  it('用户关掉后不再自动加回;卸载即清掉页签与关闭记录,重装视同首次启用', () => {
    syncGhostPanelRegistrations([ghost('docked-panel')]);
    const [tab] = getGlobalTabs();
    removeGlobalTab(tab.id);
    expect(instanceIds()).toEqual([]);
    syncGhostPanelRegistrations([ghost('docked-panel')]);
    expect(instanceIds()).toEqual([]);

    syncGhostPanelRegistrations([]);
    syncGhostPanelRegistrations([ghost('docked-panel')]);
    expect(instanceIds()).toEqual(['docked-panel']);
  });

  it('停用的插件保留页签数据(投影层按可用性隐藏),重新启用原位回来;停用期间不新加', () => {
    syncGhostPanelRegistrations([ghost('ghost-a'), ghost('ghost-b')]);
    expect(instanceIds()).toEqual(['ghost-a', 'ghost-b']);
    syncGhostPanelRegistrations([ghost('ghost-a', { enabled: false }), ghost('ghost-b')]);
    expect(instanceIds()).toEqual(['ghost-a', 'ghost-b']);
    syncGhostPanelRegistrations([
      ghost('ghost-a', { enabled: false }),
      ghost('ghost-b'),
      ghost('ghost-c', { enabled: false }),
    ]);
    expect(instanceIds()).toEqual(['ghost-a', 'ghost-b']);
  });
});

describe('pickGhostPanelMediaUri · 右键命中参数挑媒体地址', () => {
  const uri = (p: string) => `cindy-ghost://my-ghost/${p}`;
  it('srcURL 优先(直接右键在 img/video 上);linkURL 兜底(视频缩略命中外层 <a>)', () => {
    expect(
      pickGhostPanelMediaUri(
        { srcURL: uri('media/a.png'), linkURL: uri('media/b.mp4') },
        'my-ghost',
      ),
    ).toBe(uri('media/a.png'));
    expect(pickGhostPanelMediaUri({ srcURL: '', linkURL: uri('preview/b.mp4') }, 'my-ghost')).toBe(
      uri('preview/b.mp4'),
    );
  });
  it('非媒体地址 / 别的意识地址返回 null,不弹菜单', () => {
    expect(
      pickGhostPanelMediaUri({ srcURL: 'https://x/a.png', linkURL: '' }, 'my-ghost'),
    ).toBeNull();
    expect(
      pickGhostPanelMediaUri(
        { srcURL: 'cindy-ghost://other/media/a.png', linkURL: '' },
        'my-ghost',
      ),
    ).toBeNull();
    expect(pickGhostPanelMediaUri({ srcURL: uri('a.png'), linkURL: '' }, 'my-ghost')).toBeNull();
  });
});
