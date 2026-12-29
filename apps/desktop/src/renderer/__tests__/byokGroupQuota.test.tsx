// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ByokGroupQuotaSnapshot } from '../../shared/modelAccess';
import { groupQuotaAmount, groupQuotaMeter, isGroupQuotaProvider } from '../components/new-chat/byokGroupQuotaPresentation';
import { useByokGroupQuota } from '../components/new-chat/useByokGroupQuota';
import { UnifiedModelRow } from '../components/new-chat/UnifiedModelRow';

const auth = vi.hoisted(() => ({ organizationId: 'org' as string | null, member: 'one', generation: 1 }));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => auth.organizationId ? { membershipKind: 'org', orgId: auth.organizationId, id: auth.member } : null,
  useOptionalDataOwnerGeneration: () => auth.generation,
}));
vi.mock('react-i18next', async importOriginal => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

describe('group quota display', () => {
  it.each([
    [100, 79.9, 'ok', 20, false],
    [100, 80, 'warn', 20, false],
    [100, 94.9, 'warn', 5, false],
    [100, 95, 'hot', 5, false],
    [100, 99.999, 'hot', 1, false],
    [100, 100, 'hot', 0, true],
    [100, 101, 'hot', 0, true],
    [0, 0, 'hot', 0, true],
  ])('formats limit %s and spend %s', (limit, spend, tone, percent, exhausted) => {
    expect(groupQuotaMeter({ limit, spend })).toMatchObject({ tone, percent, exhausted });
  });

  it('formats major currency units and distinguishes a positive sub-cent balance', () => {
    expect(groupQuotaAmount(1180, 'CNY', 'zh-CN')).toEqual({ amount: '¥1,180', minimum: false });
    expect(groupQuotaAmount(1500 - 1499.9, 'USD', 'en')).toEqual({ amount: '$0.1', minimum: false });
    expect(groupQuotaAmount(0.001, 'CNY', 'zh-CN')).toEqual({ amount: '¥0.01', minimum: true });
  });
});

const snapshot: ByokGroupQuotaSnapshot = { organizationId: 'org', currency: 'CNY', groups: [], consoleUsageUrl: null };
const read = vi.fn<() => Promise<ByokGroupQuotaSnapshot | null>>();
const openExternal = vi.fn();
const callbacks = new Set<(visible: boolean) => void>();
let element: HTMLDivElement;

function visible(value: boolean) {
  act(() => callbacks.forEach(callback => callback(value)));
}

function mount(open: boolean, candidates: boolean) {
  const ref = { current: element };
  return renderHook(props => useByokGroupQuota(ref, props.open, props.candidates), { initialProps: { open, candidates } });
}

beforeEach(() => {
  Object.assign(auth, { organizationId: 'org', member: 'one', generation: 1 });
  read.mockReset().mockResolvedValue(snapshot);
  openExternal.mockReset();
  element = document.createElement('div');
  document.body.append(element);
  vi.stubGlobal('electronAPI', { modelAccess: { getByokGroupQuota: read }, openExternal });
  vi.stubGlobal('IntersectionObserver', class {
    constructor(private readonly callback: IntersectionObserverCallback) {}
    private readonly notify = (visible: boolean) => this.callback([
      { isIntersecting: visible, intersectionRatio: Number(visible) } as IntersectionObserverEntry,
    ], this as unknown as IntersectionObserver);
    observe() { callbacks.add(this.notify); }
    disconnect() { callbacks.delete(this.notify); }
  });
});

function rowProps(): ComponentProps<typeof UnifiedModelRow> {
  return {
    entry: {
      providerId: 'byok-acme', modelId: 'byok-acme/astra', displayName: 'Astra',
      candidates: ['codex'], recommended: 'codex', nativeAgent: 'codex', capabilities: {},
    },
    anchor: { kind: 'model', providerId: 'byok-acme', modelId: 'byok-acme/astra' },
    config: null, selected: false, active: false, isFavoriteRow: false, justFavorited: false, interactionDisabled: false,
    providers: [], effortLabelOf: (_, effort) => effort,
    onReveal: vi.fn(), onRevealForKeyboard: vi.fn(), onSelect: vi.fn(),
  };
}

const quota = {
  currency: 'USD' as const, consoleUsageUrl: 'https://console.example.test/orgs/org/personal/overview',
  group: { accessGroupId: 'limited', name: 'Monthly Astra', models: ['Astra Preview'], modelIds: ['byok-acme/astra'], limit: 100, spend: 20, resetAt: null },
};

describe('quota within the model row', () => {
  it('omits the badge for nonmembers and for an application-locked matching row', () => {
    const props = rowProps();
    const view = render(<UnifiedModelRow {...props} />);
    expect(view.container.querySelector('[data-byok-group-quota]')).toBeNull();
    const access = { state: 'requires_application', reason: 'not_listed' } as const;
    view.rerender(<UnifiedModelRow {...props} entry={{ ...props.entry, upstreamAccess: access }}
      upstreamApplication={{ access: { providerId: props.entry.providerId, upstreamGuide: { hint: 'Complete training' } }, grouped: true }} groupQuota={quota} />);
    expect(view.container.querySelector('[data-upstream-application-row]')).not.toBeNull();
    expect(view.container.querySelector('[data-byok-group-quota]')).toBeNull();
  });

  it('hovers, pins, and dismisses details without selecting the row', async () => {
    vi.useFakeTimers();
    try {
      const props = rowProps();
      const view = render(<UnifiedModelRow {...props} groupQuota={quota} />);
      const badge = view.container.querySelector('[data-byok-group-quota]')!;
      fireEvent.pointerOver(badge, { pointerType: 'mouse' });
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(screen.getByRole('dialog', { hidden: true }).textContent).toContain('Monthly Astra');
      expect(screen.getByRole('dialog', { hidden: true }).textContent).toContain('Astra Preview');
      fireEvent.pointerDown(badge);
      fireEvent.keyDown(badge, { key: 'Enter' });
      fireEvent.keyDown(badge, { key: ' ' });
      fireEvent.click(badge);
      fireEvent.pointerOut(badge);
      act(() => vi.advanceTimersByTime(250));
      expect(screen.getByRole('dialog', { hidden: true })).toBeTruthy();
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
      expect(props.onSelect).not.toHaveBeenCalled();
      expect(props.onRevealForKeyboard).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows only managed and enterprise plugin names even with identical IDs on personal and route providers', () => {
    const props = rowProps();
    const managed = { id: 'managed/astra', name: 'Astra', contextWindow: 16_384, efforts: [], defaultEffort: null };
    const plugin = { ...managed, id: 'byok-acme/sonnet', name: 'Sonnet', byokPluginOnly: true };
    const xd: (typeof props.providers)[number] = {
      id: 'xd', source: 'builtin', name: 'XD Gateway', agents: ['codex'], auth: { method: 'managed' },
      connected: true, routing: {}, models: { codex: [managed] },
    };
    const providers: typeof props.providers = [
      xd,
      { ...xd, id: 'byok-acme', source: 'organization', name: 'Studio', models: {}, byokPluginModels: [plugin] },
      { ...xd, id: 'custom', source: 'user', name: 'Personal', models: { codex: [managed, plugin] } },
      { ...xd, id: 'sroute:local', source: 'organization', name: 'Route' },
      { ...xd, id: 'openai', name: 'Other built-in' },
    ];
    expect(providers.filter(isGroupQuotaProvider).map(provider => provider.id)).toEqual(['xd', 'byok-acme']);
    const group = { ...quota.group, modelIds: [managed.id, plugin.id], models: ['Fallback A', 'Fallback B'] };
    const view = render(<UnifiedModelRow {...props} entry={{ ...props.entry, providerId: 'xd', modelId: managed.id }}
      providers={providers} groupQuota={{ ...quota, group }} />);
    fireEvent.click(view.container.querySelector('[data-byok-group-quota]')!);
    const names = screen.getAllByRole('listitem', { hidden: true }).map(item => item.title);
    expect(names).toEqual(['settings.providers.xd.title · Astra', 'Studio · Sonnet']);
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it('identifies the organization model in quota details when a custom source uses the same model ID', () => {
    const props = rowProps();
    const model = { id: props.entry.modelId, name: 'Astra', contextWindow: 16_384, efforts: [], defaultEffort: null };
    const providers: typeof props.providers = [
      {
        id: 'custom-acme', name: 'Private connection', source: 'user', agents: ['codex'],
        auth: { method: 'none' }, connected: true, routing: {}, models: { codex: [model] },
      },
      {
        id: props.entry.providerId, name: 'Organization connection', source: 'organization', agents: ['codex'],
        auth: { method: 'managed' }, connected: true, routing: {}, models: { codex: [model] },
      },
    ];
    const view = render(<UnifiedModelRow {...props} providers={providers} groupQuota={quota} />);
    fireEvent.click(view.container.querySelector('[data-byok-group-quota]')!);
    const details = screen.getByRole('dialog', { hidden: true });
    expect(details.textContent).toContain('Organization connection · Astra');
    expect(details.textContent).not.toContain('Private connection · Astra');
    expect(props.onSelect).not.toHaveBeenCalled();
  });

  it('uses the current row for a repeated organization ID and falls back for a casing mismatch', () => {
    const props = rowProps();
    const member = { id: props.entry.modelId, name: 'Astra', contextWindow: 16_384, efforts: [], defaultEffort: null };
    const current: (typeof props.providers)[number] = {
      id: props.entry.providerId, name: 'Current organization source', source: 'organization', agents: ['codex'],
      auth: { method: 'managed' }, connected: true, routing: {}, models: { codex: [member] },
    };
    const providers = [
      { ...current, id: 'other-org-source', name: 'Other organization source' },
      {
        ...current, id: 'case-variant', name: 'Case variant',
        models: { codex: [{ ...member, id: 'byok-acme/NOVA', name: 'Different ID' }] },
      },
      current,
    ];
    const group = {
      ...quota.group, modelIds: [...quota.group.modelIds, 'byok-acme/nova'],
      models: [...quota.group.models, 'Nova Preview'],
    };
    const view = render(<UnifiedModelRow {...props} providers={providers} groupQuota={{ ...quota, group }} />);
    fireEvent.click(view.container.querySelector('[data-byok-group-quota]')!);
    const details = screen.getByRole('dialog', { hidden: true });
    expect(details.textContent).toContain('Current organization source · Astra');
    expect(details.textContent).not.toContain('Other organization source');
    expect(details.textContent).toContain('Nova Preview');
    expect(details.textContent).not.toContain('Different ID');
  });

  it('identifies the period for a positive balance, including the monthly-only fallback', () => {
    const day = { ...quota.group, daily: true, limit: 20, spend: 5 };
    const view = render(<UnifiedModelRow {...rowProps()} groupQuota={{ ...quota, group: day }} />);
    const badge = () => view.container.querySelector('[data-byok-group-quota]')?.textContent;
    expect(badge()).toContain('newChat.modelSelector.groupQuota.dailyShort');
    view.rerender(<UnifiedModelRow {...rowProps()} groupQuota={quota} />);
    expect(badge()).toContain('newChat.modelSelector.groupQuota.short');
  });

  it('keeps all three periods when the weekly quota is exhausted', async () => {
    const month = quota.group;
    const day = { ...month, daily: true, limit: 20, spend: 5 };
    const week = { ...month, weekly: true, limit: 80, spend: 80 };
    read.mockResolvedValueOnce({ ...snapshot, groups: [month, day, week] });
    const hook = mount(true, true);
    await act(async () => { visible(true); });
    const id = month.modelIds[0]!;
    expect(hook.result.current?.models.get(id)).toEqual(week);
    const otherPeriods = hook.result.current?.otherPeriods.get(id);
    expect(otherPeriods).toEqual([month, day]);
    const view = render(<UnifiedModelRow {...rowProps()} groupQuota={{ ...quota, group: week, otherPeriods }} />);
    fireEvent.click(view.container.querySelector('[data-byok-group-quota="exhausted"]')!);
    expect(screen.getByText('newChat.modelSelector.groupQuota.weeklyUsed')).toBeTruthy();
    expect(screen.getAllByRole('progressbar')).toHaveLength(3);
    expect(screen.getAllByText('newChat.modelSelector.groupQuota.models')).toHaveLength(1);
  });

  it('shows both periods and the daily reset when today is exhausted', () => {
    const daily = { ...quota.group, daily: true, limit: 20, spend: 20, resetAt: new Date(Date.now() + 86_400_000).toISOString() };
    const view = render(<UnifiedModelRow {...rowProps()} groupQuota={{ ...quota, group: daily, otherPeriods: [quota.group] }} />);
    fireEvent.click(view.container.querySelector('[data-byok-group-quota="exhausted"]')!);
    expect(screen.getAllByText('newChat.modelSelector.groupQuota.models')).toHaveLength(1);
    expect(screen.getAllByText(quota.group.name)).toHaveLength(1);
    expect(screen.getByText('newChat.modelSelector.groupQuota.dailyUsed')).toBeTruthy();
    expect(screen.getByText('newChat.modelSelector.groupQuota.usedTotal')).toBeTruthy();
    expect(screen.getAllByText('newChat.modelSelector.groupQuota.reset').length).toBeGreaterThan(0);
  });

  it('opens usage for exhausted groups and leaves the model selectable', () => {
    const props = rowProps();
    const view = render(<UnifiedModelRow {...props} groupQuota={{ ...quota, group: { ...quota.group, spend: 101 } }} />);
    fireEvent.click(view.container.querySelector('[data-byok-group-quota="exhausted"]')!);
    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.xd.asset.viewUsage' }));
    expect(openExternal).toHaveBeenCalledWith(quota.consoleUsageUrl);
    expect(props.onSelect).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('option'));
    expect(props.onSelect).toHaveBeenCalledTimes(1);
  });
});

afterEach(() => {
  cleanup();
  element.remove();
  vi.unstubAllGlobals();
});

describe('on-demand quota fetching', () => {
  it.each([true, false])('shows the later reset first when both quotas are exhausted, daily first %s', async dailyFirst => {
    const month = { ...quota.group, spend: 115, resetAt: new Date(Date.now() + 90_000).toISOString() };
    const day = { ...month, daily: true, limit: 20, spend: 50, resetAt: new Date(Date.now() + 60_000).toISOString() };
    read.mockResolvedValueOnce({ ...snapshot, groups: dailyFirst ? [day, month] : [month, day] });
    const hook = mount(true, true);
    await act(async () => { visible(true); });
    expect(hook.result.current?.models.get(month.modelIds[0]!)).toEqual(month);
    expect(hook.result.current?.otherPeriods.get(month.modelIds[0]!)).toEqual([day]);
  });

  it('keeps both periods for the same model and reorders them after the daily reset', async () => {
    vi.useFakeTimers();
    try {
      const id = quota.group.modelIds[0]!;
      const month = { ...quota.group, limit: 500, spend: 489, resetAt: new Date(Date.now() + 60_000).toISOString() };
      const day = { ...month, daily: true, limit: 20, spend: 20, resetAt: new Date(Date.now() + 1_000).toISOString() };
      const fresh = { ...day, spend: 0, resetAt: new Date(Date.now() + 120_000).toISOString() };
      read.mockResolvedValueOnce({ ...snapshot, groups: [month, day] })
        .mockResolvedValueOnce({ ...snapshot, groups: [fresh, month] });
      const hook = mount(true, true);
      await act(async () => { visible(true); });
      expect(hook.result.current?.models.get(id)).toEqual(day);
      expect(hook.result.current?.otherPeriods.get(id)).toEqual([month]);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(hook.result.current?.models.get(id)).toEqual(month);
      expect(hook.result.current?.otherPeriods.get(id)).toEqual([fresh]);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hides exhausted quota at reset while keeping other groups and refreshing the visible panel', async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const exhausted = { ...quota.group, spend: 100, resetAt: new Date(start + 40_000).toISOString() };
      const active = { ...quota.group, accessGroupId: 'nova', models: ['Nova'], modelIds: ['byok-acme/nova'],
        resetAt: new Date(start + 60_000).toISOString() };
      const newCycle = { ...exhausted, spend: 0, resetAt: new Date(start + 120_000).toISOString() };
      const refresh = Promise.withResolvers<ByokGroupQuotaSnapshot>();
      read.mockResolvedValueOnce({ ...snapshot, groups: [exhausted, active] })
        .mockReturnValueOnce(refresh.promise)
        .mockResolvedValueOnce({ ...snapshot, groups: [newCycle, active] });
      const hook = mount(true, true);
      await act(async () => { visible(true); });
      await act(async () => { await vi.advanceTimersByTimeAsync(39_999); });
      expect(hook.result.current?.models.get(exhausted.modelIds[0]!)).toEqual(exhausted);
      expect(read).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect([...hook.result.current!.models.values()]).toEqual([active]);
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(hook.result.current?.models.size).toBe(0);
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => { refresh.resolve({ ...snapshot, groups: [exhausted, active] }); });
      expect([...hook.result.current!.models.values()]).toEqual([newCycle]);
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('quota that expires during a refresh', () => {
    let hook: ReturnType<typeof mount>;
    let refresh: ReturnType<typeof Promise.withResolvers<ByokGroupQuotaSnapshot>>;
    let previousCycle: ByokGroupQuotaSnapshot;

    beforeEach(async () => {
      vi.useFakeTimers();
      const start = Date.now();
      const first = { ...quota.group, spend: 100, resetAt: new Date(start + 1_000).toISOString() };
      const second = { ...first, accessGroupId: 'nova', models: ['Nova'], modelIds: ['byok-acme/nova'],
        resetAt: new Date(start + 2_000).toISOString() };
      previousCycle = { ...snapshot, groups: [first, second] };
      refresh = Promise.withResolvers<ByokGroupQuotaSnapshot>();
      read.mockResolvedValueOnce(previousCycle).mockReturnValueOnce(refresh.promise);
      hook = mount(true, true);
      await act(async () => { visible(true); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(hook.result.current?.models.size).toBe(0);
      expect(read).toHaveBeenCalledTimes(2);
    });

    afterEach(() => vi.useRealTimers());

    it('defers the follow-up until the panel is visible again after a failed refresh', async () => {
      visible(false);
      await act(async () => { refresh.reject(new Error('offline')); });
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => { visible(true); });
      expect(read).toHaveBeenCalledTimes(3);
    });

    it.each(['switching accounts', 'unmounting'] as const)('discards the queued follow-up when %s', async action => {
      if (action === 'switching accounts') {
        auth.member = 'two';
        auth.generation++;
        hook.rerender({ open: true, candidates: true });
      } else {
        hook.unmount();
      }
      await act(async () => { refresh.resolve(previousCycle); });
      expect(read).toHaveBeenCalledTimes(2);
      if (action === 'switching accounts') {
        expect(hook.result.current).toBeNull();
        await act(async () => { visible(true); });
        expect(hook.result.current?.currency).toBe('CNY');
        expect(read).toHaveBeenCalledTimes(3);
      }
    });

    it('does not keep retrying when the follow-up still returns expired groups', async () => {
      read.mockResolvedValue(previousCycle);
      await act(async () => { refresh.resolve(previousCycle); });
      expect(hook.result.current?.models.size).toBe(0);
      expect(read).toHaveBeenCalledTimes(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      visible(false);
      await act(async () => { visible(true); });
      expect(read).toHaveBeenCalledTimes(3);
    });
  });

  it.each(['hidden', 'visible'] as const)('recovers an expired group when a %s panel receives the IPC reply before its expiry timer runs', async visibility => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const first = { ...quota.group, spend: 100, resetAt: new Date(start + 1_000).toISOString() };
      const second = { ...first, accessGroupId: 'nova', models: ['Nova'], modelIds: ['byok-acme/nova'],
        resetAt: new Date(start + 1_100).toISOString() };
      const firstNewCycle = { ...first, spend: 0, resetAt: new Date(start + 60_000).toISOString() };
      const secondNewCycle = { ...second, spend: 0, resetAt: new Date(start + 61_000).toISOString() };
      const refresh = Promise.withResolvers<ByokGroupQuotaSnapshot>();
      const followUp = Promise.withResolvers<ByokGroupQuotaSnapshot>();
      read.mockResolvedValueOnce({ ...snapshot, groups: [first, second] })
        .mockReturnValueOnce(refresh.promise)
        .mockReturnValueOnce(followUp.promise);
      const hook = mount(true, true);
      await act(async () => { visible(true); });
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      visible(visibility === 'visible');
      vi.setSystemTime(start + 1_150);
      expect([...hook.result.current!.models.values()]).toEqual([second]);
      expect(read).toHaveBeenCalledTimes(2);
      await act(async () => {
        refresh.resolve({ ...snapshot, groups: [firstNewCycle, second] });
        if (visibility === 'visible') await vi.advanceTimersByTimeAsync(100);
      });
      expect([...hook.result.current!.models.values()]).toEqual([firstNewCycle]);
      expect(read).toHaveBeenCalledTimes(visibility === 'hidden' ? 2 : 3);
      await act(async () => { visible(true); });
      expect(read).toHaveBeenCalledTimes(3);
      await act(async () => { followUp.resolve({ ...snapshot, groups: [firstNewCycle, secondNewCycle] }); });
      expect(read).toHaveBeenCalledTimes(3);
      expect([...hook.result.current!.models.values()]).toEqual([firstNewCycle, secondNewCycle]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('waits until the panel is visible to refresh expired quota', async () => {
    vi.useFakeTimers();
    try {
      const group = { ...quota.group, resetAt: new Date(Date.now() + 1_000).toISOString() };
      read.mockResolvedValueOnce({ ...snapshot, groups: [group] });
      const hook = mount(true, true);
      await act(async () => { visible(true); });
      visible(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(hook.result.current?.models.size).toBe(0);
      expect(read).toHaveBeenCalledTimes(1);
      await act(async () => { visible(true); });
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts once when open and visible, and ignores repeats', async () => {
    const hook = mount(false, true);
    visible(true);
    expect(read).not.toHaveBeenCalled();
    hook.rerender({ open: true, candidates: true });
    visible(false);
    expect(read).not.toHaveBeenCalled();
    element.hidden = true;
    visible(true);
    expect(read).not.toHaveBeenCalled();
    element.hidden = false;
    await act(async () => { visible(true); });
    visible(true);
    expect(read).toHaveBeenCalledTimes(1);
    expect(hook.result.current?.currency).toBe('CNY');
  });

  it('skips requests without an organization or unlocked candidates', () => {
    const hook = mount(true, false);
    visible(true);
    expect(read).not.toHaveBeenCalled();
    auth.organizationId = null;
    hook.rerender({ open: true, candidates: true });
    visible(true);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps the request across candidate changes and discards it on account changes', async () => {
    const first = Promise.withResolvers<ByokGroupQuotaSnapshot>();
    read.mockReturnValueOnce(first.promise);
    const hook = mount(true, true);
    visible(true);
    hook.rerender({ open: true, candidates: false });
    hook.rerender({ open: true, candidates: true });
    visible(true);
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { first.resolve(snapshot); });
    expect(hook.result.current?.currency).toBe('CNY');
    const previous = Promise.withResolvers<ByokGroupQuotaSnapshot>();
    read.mockReturnValueOnce(previous.promise);
    hook.rerender({ open: false, candidates: true });
    hook.rerender({ open: true, candidates: true });
    visible(true);
    auth.member = 'two';
    auth.generation++;
    hook.rerender({ open: true, candidates: true });
    await act(async () => { previous.resolve(snapshot); });
    expect(hook.result.current).toBeNull();
    await act(async () => { visible(true); });
    expect(hook.result.current?.currency).toBe('CNY');
    expect(read).toHaveBeenCalledTimes(3);
  });
});
