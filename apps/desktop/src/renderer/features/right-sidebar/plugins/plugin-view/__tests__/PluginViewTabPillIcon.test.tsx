// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

const installedGhostsMock = vi.hoisted(() => ({ list: [] as unknown[] }));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => installedGhostsMock.list,
  readInstalledGhostsSnapshot: () => installedGhostsMock.list,
}));

import * as registry from '../../../registry';

import '../../../plugins/plugin-view';

const INSTANCE_ID = 'hindsight-memory';
const ICON = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==';

function installGhost(overrides: Record<string, unknown> = {}): void {
  installedGhostsMock.list = [
    {
      instanceKey: INSTANCE_ID,
      enabled: true,
      iconDataUrl: ICON,
      manifest: { id: INSTANCE_ID, name: 'Hindsight 记忆' },
      ...overrides,
    },
  ];
}

function renderPill() {
  const kind = registry.getTabKind('plugin-view')!;
  const Icon = kind.TabPillIcon!;
  return render(<Icon state={{ instanceId: INSTANCE_ID }} sessionId="session-a" active />);
}

describe('plugin-view 页签图标', () => {
  afterEach(cleanup);
  afterAll(() => registry._resetTabKindRegistry());

  it('插件有品牌图标时渲染插件图片', () => {
    installGhost();
    const view = renderPill();

    const image = view.container.querySelector('img');
    expect(image?.getAttribute('src')).toBe(ICON);
    expect(view.container.querySelector('.lucide-puzzle')).toBeNull();
  });

  it('插件没有图标时回退到 mainView 指定的系统图标', () => {
    installGhost({ iconDataUrl: undefined, manifest: { id: INSTANCE_ID, name: 'x', mainView: { icon: 'database' } } });
    const view = renderPill();

    expect(view.container.querySelector('img')).toBeNull();
    expect(view.container.querySelector('.lucide-database')).toBeTruthy();
  });

  it.each([
    ['tablet-smartphone', 'tablet-smartphone'],
    ['future-device', 'database'],
    ['constructor', 'database'],
  ])('renders the supported navigation symbol for %s', (preferredIcon, expected) => {
    installGhost({ iconDataUrl: undefined, manifest: { id: INSTANCE_ID, name: 'x', mainView: { icon: 'database', preferredIcon } } });
    expect(renderPill().container.querySelector('.lucide-' + expected)).toBeTruthy();
  });

  it('插件既没有图标也没有 mainView.icon 时显示默认拼图', () => {
    installGhost({ iconDataUrl: undefined });
    const view = renderPill();

    expect(view.container.querySelector('img')).toBeNull();
    expect(view.container.querySelector('.lucide-puzzle')).toBeTruthy();
  });

  it('插件未安装时显示默认拼图', () => {
    installedGhostsMock.list = [];
    const view = renderPill();

    expect(view.container.querySelector('img')).toBeNull();
    expect(view.container.querySelector('.lucide-puzzle')).toBeTruthy();
  });
});