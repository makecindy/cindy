// @vitest-environment jsdom

// 2026-11-13 产品试用反馈：模式不能收藏、也不在「全部」里。现在「全部」整段列出模式，行尾 ☆ 收藏后出现在「收藏」，
// 点 ☆ 只收藏不选中。真实入口：ModelGroupsPickerSection + 跨端同步的收藏存储(modelFavorites)。Tier: unit。
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ModelGroupsConfig } from '../../../../shared/modelGroups';

const i18nValue = { t: (key: string) => key };
vi.mock('react-i18next', () => ({ useTranslation: () => i18nValue }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({ getDataOwnerGeneration: () => ({ dataOwnerId: 'owner-a' }) }));

import { MODEL_GROUP_FAVORITE_PROVIDER_ID } from '@cindy/device-link';

import { __resetForTest, __STORAGE_KEY, addModelFavorite, listModelFavorites, removeModelFavorite } from '@/state/modelFavorites';

import { ModelGroupsPickerSection } from '../ModelGroupsPickerSection';

const config = {
  routes: [
    { id: 'dev', name: 'Dev', strategy: 'order', candidates: [] },
    { id: 'cheap', name: 'Cheap', strategy: 'cheapest', candidates: [] },
  ],
} as unknown as ModelGroupsConfig;

afterEach(() => {
  __resetForTest();
  localStorage.clear();
});

describe('ModelGroupsPickerSection', () => {
  it('selects a same-name Magpie group by its original ID', async () => {
    const ids = ['group/daily', 'auto/daily'];
    const config: ModelGroupsConfig = { routes: ids.map((model, i) => ({
      id: 'daily-' + i, name: 'Daily', strategy: 'order', magpie: true,
      candidates: [{ agentKind: 'pi', providerId: 'magpie-local-3425', model }],
    })) };
    const onSelect = vi.fn();
    const view = render(<ModelGroupsPickerSection picker={{ config, active: null, onSelect }}
      query="auto/daily" onPicked={vi.fn()} variant="search" />);
    await act(async () => fireEvent.click(screen.getByText('Daily')));
    expect(onSelect.mock.calls[0][0]).toMatchObject({ id: 'daily-1' });
    view.unmount();
  });
  it('lists every mode in 全部, and a starred mode shows up under 收藏 without being selected', () => {
    const onSelect = vi.fn();
    const picker = { config, active: null, onSelect, onManage: vi.fn() };
    const all = render(<ModelGroupsPickerSection picker={picker} query="" onPicked={vi.fn()} variant="all" />);
    expect(screen.getByRole('group', { name: 'modelGroups.title' })).toBeTruthy();
    expect(screen.getByText('Dev')).toBeTruthy();
    expect(screen.getByText('Cheap')).toBeTruthy();

    fireEvent.click(all.container.querySelector('[data-model-group-favorite="cheap"]')!);
    expect(onSelect).not.toHaveBeenCalled();
    expect(all.container.querySelector('[data-model-group-favorite="cheap"]')?.getAttribute('aria-pressed')).toBe('true');
    all.unmount();

    const favorites = render(<ModelGroupsPickerSection picker={picker} query="" onPicked={vi.fn()} variant="favorites" />);
    expect(screen.queryByText('Dev')).toBeNull();
    fireEvent.click(screen.getByText('Cheap'));
    expect(onSelect).toHaveBeenCalledWith({ type: 'route', id: 'cheap' });
    favorites.unmount();

    // 路由收藏走跨端同步的收藏通道，手机端也能看到。
    expect(listModelFavorites()).toEqual([
      expect.objectContaining({ providerId: MODEL_GROUP_FAVORITE_PROVIDER_ID, modelId: 'cheap' }),
    ]);

    // 选择器都关着时，同账号的另一个窗口(或手机)取消了收藏：再打开要看到最新的。
    const stored = JSON.parse(localStorage.getItem(__STORAGE_KEY)!) as { items: unknown[] };
    localStorage.setItem(__STORAGE_KEY, JSON.stringify({ ...stored, items: [] }));
    window.dispatchEvent(new StorageEvent('storage', { key: __STORAGE_KEY, storageArea: localStorage }));
    const reopened = render(<ModelGroupsPickerSection picker={picker} query="" onPicked={vi.fn()} variant="all" />);
    expect(reopened.container.querySelector('[data-model-group-favorite="cheap"]')?.getAttribute('aria-pressed')).toBe('false');
    reopened.unmount();
  });

  // 升级前收藏只存在本机 localStorage：打开选择器时搬进同步通道并删掉旧键，之后在别处取消不会被旧记录顶回来。
  it('migrates legacy local route favorites into the synced favorites once', () => {
    localStorage.setItem('cindy:modelGroupFavorites:v1:owner-a', JSON.stringify(['dev']));
    const picker = { config, active: null, onSelect: vi.fn(), onManage: vi.fn() };
    const view = render(<ModelGroupsPickerSection picker={picker} query="" onPicked={vi.fn()} variant="all" />);
    expect(view.container.querySelector('[data-model-group-favorite="dev"]')?.getAttribute('aria-pressed')).toBe('true');
    expect(localStorage.getItem('cindy:modelGroupFavorites:v1:owner-a')).toBeNull();
    const migrated = listModelFavorites().find((item) => item.modelId === 'dev');
    expect(migrated?.providerId).toBe(MODEL_GROUP_FAVORITE_PROVIDER_ID);

    act(() => removeModelFavorite(migrated!.uid));
    expect(view.container.querySelector('[data-model-group-favorite="dev"]')?.getAttribute('aria-pressed')).toBe('false');
    view.unmount();
  });

  // 回归(2026-12-01 PR 设置跟进模型选模型组无反应): 异步 onSelect 解析前不得提前调 onPicked 关闭弹窗，
  // 否则像 GhostCardModelSelect / PluginModelPickerPopover 这类关闭即结算的选择器会吞掉选择。Tier: unit。
  it('waits for async onSelect before calling onPicked and stays open when selection returns false or rejects', async () => {
    let settle!: (applied: boolean) => void;
    const onSelect = vi.fn(() => new Promise<boolean>((resolve) => { settle = resolve; }));
    const onPicked = vi.fn();
    const view = render(
      <ModelGroupsPickerSection picker={{ config, active: null, onSelect }} query="" onPicked={onPicked} variant="all" />,
    );
    fireEvent.click(screen.getByText('Dev'));
    expect(onSelect).toHaveBeenCalledExactlyOnceWith({ type: 'route', id: 'dev' });
    expect(onPicked).not.toHaveBeenCalled();

    // 解析期间重复点击不并发触发第二次解析。
    fireEvent.click(screen.getByText('Cheap'));
    expect(onSelect).toHaveBeenCalledTimes(1);

    await act(async () => { settle(false); });
    expect(onPicked).not.toHaveBeenCalled();

    // 失败后释放锁，再次点击成功时才收起。
    onSelect.mockImplementationOnce(() => Promise.reject(new Error('network')));
    await act(async () => { fireEvent.click(screen.getByText('Cheap')); });
    expect(onPicked).not.toHaveBeenCalled();

    onSelect.mockImplementationOnce(() => Promise.resolve(true));
    await act(async () => { fireEvent.click(screen.getByText('Dev')); });
    expect(onPicked).toHaveBeenCalledTimes(1);
    view.unmount();
  });

  // 2026-12-02 回归：自定义路由 note 在选择器行内展示，且输入 note 关键词时可匹配到对应路由。
  it('displays route note and matches search queries against note text', () => {
    const notedConfig = {
      routes: [
        { id: 'expert', name: '专家', note: '复杂架构设计与疑难排障', strategy: 'expiring', candidates: [] },
        { id: 'worker', name: '苦工', note: '批量改写和日常杂活', strategy: 'order', candidates: [] },
      ],
    } as unknown as ModelGroupsConfig;
    const picker = { config: notedConfig, active: null, onSelect: vi.fn() };

    const all = render(<ModelGroupsPickerSection picker={picker} query="" onPicked={vi.fn()} variant="all" />);
    const notes = Array.from(all.container.querySelectorAll('[data-model-group-note]')).map((el) => el.textContent);
    expect(notes).toEqual(['复杂架构设计与疑难排障', '批量改写和日常杂活']);
    all.unmount();

    const filtered = render(<ModelGroupsPickerSection picker={picker} query="疑难排障" onPicked={vi.fn()} variant="all" />);
    expect(screen.getByText('专家')).toBeTruthy();
    expect(screen.queryByText('苦工')).toBeNull();
    filtered.unmount();
  });

  // PR #15216: the mounted managed picker must not detach during an async route choice,
  // even though earlier coverage only checked a second choice. Select, try detach, then reject. Tier: unit.
  it('keeps the existing binding during selection and allows detach after a failed selection', async () => {
    let settle!: (applied: boolean) => void;
    const onDetach = vi.fn();
    const onPicked = vi.fn();
    render(<ModelGroupsPickerSection picker={{
      config,
      active: { type: 'route', id: 'dev' },
      managedMeta: { selection: { type: 'route', id: 'dev' }, routeName: 'Dev', autoSwitch: true },
      onDetach,
      onSelect: () => new Promise<boolean>((resolve) => { settle = resolve; }),
    }} query="" variant="all" onPicked={onPicked} />);
    fireEvent.click(screen.getByText('Cheap'));
    const detach = screen.getByRole('button', { name: 'modelGroups.picker.detach' });
    fireEvent.click(detach);
    expect(onDetach).not.toHaveBeenCalled();
    expect(onPicked).not.toHaveBeenCalled();
    await act(async () => { settle(false); });
    fireEvent.click(detach);
    expect(onDetach).toHaveBeenCalledOnce();
    expect(onPicked).toHaveBeenCalledOnce();
  });

  // 回归(PR #14880 review): 插件表单 / 选模弹窗传入临时 favoritesOverride 时，点星标只改草稿副本，不写全局收藏。Tier: unit。
  it('routes star toggles to favoritesOverride without mutating the global favorites', () => {
    addModelFavorite({ providerId: MODEL_GROUP_FAVORITE_PROVIDER_ID, modelId: 'dev', agent: 'cc' });
    const globalRouteFavorites = () => listModelFavorites()
      .filter((item) => item.providerId === MODEL_GROUP_FAVORITE_PROVIDER_ID)
      .map((item) => item.modelId);
    let draft = ['dev'];
    const toggle = vi.fn((id: string) => {
      draft = draft.includes(id) ? draft.filter((item) => item !== id) : [...draft, id];
    });
    const picker = { config, active: null, onSelect: vi.fn() };
    const view = render(
      <ModelGroupsPickerSection
        picker={picker}
        query=""
        onPicked={vi.fn()}
        variant="all"
        favoritesOverride={{ items: draft, toggle }}
      />,
    );
    expect(view.container.querySelector('[data-model-group-favorite="dev"]')?.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(view.container.querySelector('[data-model-group-favorite="cheap"]')!);
    expect(toggle).toHaveBeenCalledExactlyOnceWith('cheap');
    expect(globalRouteFavorites()).toEqual(['dev']);

    view.rerender(
      <ModelGroupsPickerSection
        picker={picker}
        query=""
        onPicked={vi.fn()}
        variant="favorites"
        favoritesOverride={{ items: draft, toggle }}
      />,
    );
    expect(screen.getByText('Dev')).toBeTruthy();
    expect(screen.getByText('Cheap')).toBeTruthy();
    view.unmount();
  });

  // 回归：localStorage 写满抛错时，migrateLegacy 不得误删旧本机收藏键，避免静默丢收藏。Tier: unit。
  it('keeps the legacy localStorage key intact when persisting migrated favorites fails', () => {
    localStorage.setItem('cindy:modelGroupFavorites:v1:owner-a', JSON.stringify(['dev']));
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    try {
      const picker = { config, active: null, onSelect: vi.fn() };
      const view = render(<ModelGroupsPickerSection picker={picker} query="" onPicked={vi.fn()} variant="all" />);
      expect(view.container.querySelector('[data-model-group-favorite="dev"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(localStorage.getItem('cindy:modelGroupFavorites:v1:owner-a')).toBe(JSON.stringify(['dev']));
      view.unmount();
    } finally {
      setItemSpy.mockRestore();
    }
  });

  // 回归：已有同步收藏记录 + 两个旧本机收藏 + 写满时，每次失败的写仍会通知订阅者；迁移不得被自己的写通知重入，
  // 否则 dev / cheap 轮流顶掉对方、递归到爆栈，选择器卡死。Tier: unit。
  it('does not re-enter the legacy migration on its own failed writes', () => {
    localStorage.setItem(__STORAGE_KEY, JSON.stringify({ uidSeq: 1, items: [] }));
    localStorage.setItem('cindy:modelGroupFavorites:v1:owner-a', JSON.stringify(['dev', 'cheap']));
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('QuotaExceededError', 'QuotaExceededError');
    });
    try {
      const picker = { config, active: null, onSelect: vi.fn() };
      const view = render(<ModelGroupsPickerSection picker={picker} query="" onPicked={vi.fn()} variant="all" />);
      // 每个旧收藏最多尝试写一次。
      expect(setItemSpy.mock.calls.filter(([key]) => key === __STORAGE_KEY).length).toBeLessThanOrEqual(2);
      expect(view.container.querySelector('[data-model-group-favorite="dev"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(view.container.querySelector('[data-model-group-favorite="cheap"]')?.getAttribute('aria-pressed')).toBe('true');
      expect(localStorage.getItem('cindy:modelGroupFavorites:v1:owner-a')).toBe(JSON.stringify(['dev', 'cheap']));
      view.unmount();
    } finally {
      setItemSpy.mockRestore();
    }
  });
});
