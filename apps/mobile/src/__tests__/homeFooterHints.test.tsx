// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileUser } from '@/auth/AuthContext';
import type { NativePullDownAction } from '@/platform/chrome';

const h = vi.hoisted(() => ({
  user: null as unknown,
  disk: new Map<string, string>(),
  get: vi.fn(),
  set: vi.fn(),
}));
vi.mock('lucide-react-native', () => ({ ListChecks: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: h.user, initialized: true, isAuthenticated: true }) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: h.get, setItem: h.set } }));

import { inboxFooterKind, resolveHomeFooterHints, showsTaskSuggestionsFooter } from '@/session/homeFooterHints';
import {
  buildHomeDisplayPullDownActions, homeDisplayActionPatch, homeFooterHintActionPatch, type HomeDisplayMenuState,
} from '@/session/homeChromeMenus';
import { normalizeHomeNavigationPreferences, readHomeNavigationPreferences, saveHomeNavigationPreferences } from '@/session/homeViewPreferenceStore';
import { remoteTaskSuggestionsMode } from '@/session/remoteTaskSuggestionsModel';
import { homeNavigationOwner, useHomeMode } from '@/session/useHomeMode';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const LABEL = 'devices.list.menu.hideOptions';
const BOTH = { taskSuggestionFooterDismissed: true, inboxClearedHintHidden: true };
const NONE = { taskSuggestionFooterDismissed: false, inboxClearedHintHidden: false };
const baseState: HomeDisplayMenuState = {
  groupByProject: true, groupDialogue: false, lastActivityFilter: 'all', projectFilter: 'all', projectOrder: 'activity',
  sortBy: 'recency', statusFilter: 'active', taskInfoFields: ['time'], vendorFilter: 'all', viewMode: 'list',
};
let root: Root | undefined;
let home: ReturnType<typeof useHomeMode>;
let serial = 0;
type Mode = 'tasks' | 'inbox';

function Probe({ mode }: { mode: Mode }) { home = useHomeMode(mode); return null; }
async function render(mode: Mode = 'tasks') {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe, { mode })));
}
async function remount(mode: Mode = 'tasks') {
  await act(async () => root!.unmount());
  root = undefined;
  await render(mode);
}
const hints = (platform = 'ios') => resolveHomeFooterHints({
  platform, owner: home.owner, hydrated: home.hydrated, ready: home.footerHintsReady, preferences: home,
});
const menuState = (mode: Mode, platform = 'ios'): HomeDisplayMenuState =>
  ({ ...baseState, taskListMode: mode, ...hints(platform).menu });
const build = (state: HomeDisplayMenuState) =>
  buildHomeDisplayPullDownActions({ dialogueCount: 0, projects: [], state, t: key => key });
function find(actions: readonly NativePullDownAction[], id: string): NativePullDownAction | undefined {
  for (const action of actions) {
    const match = action.id === id ? action : find(action.subactions ?? [], id);
    if (match) return match;
  }
  return undefined;
}
const hideIds = (state: HomeDisplayMenuState) => find(build(state), 'hide')?.subactions?.map(item => item.id) ?? [];
const press = (id: string, mode: Mode, platform = 'ios') => act(async () => {
  const patch = homeFooterHintActionPatch(id, menuState(mode, platform));
  if (!patch) throw new Error(`Unavailable action ${id}`);
  await home.setFooterHints(patch);
});
const suggestions = (sessionCount: number, hasSearchOrFilter = false) =>
  remoteTaskSuggestionsMode({ sessionCount, totalSessionCount: sessionCount, ready: true, hasSearchOrFilter });
const footers = (platform = 'ios') => [0, 1, 3, 4].map(count => showsTaskSuggestionsFooter(suggestions(count), hints(platform)));
const cleared = (patch: Partial<Parameters<typeof inboxFooterKind>[0]> = {}, platform = 'ios') => inboxFooterKind({
  pendingCount: 0, collapsed: false, loading: false, narrowFiltered: false, hints: hints(platform), ...patch,
});

beforeEach(() => {
  h.disk.clear();
  h.user = { id: `hint-account-${++serial}`, passportId: 'passport', membershipKind: 'personal', orgId: null } as MobileUser;
  h.get.mockReset().mockImplementation(async (key: string) => h.disk.get(key) ?? null);
  h.set.mockReset().mockImplementation(async (key: string, value: string) => { h.disk.set(key, value); });
});
afterEach(() => { act(() => root?.unmount()); root = undefined; vi.useRealTimers(); });

describe('home footer hints on iOS', () => {
  it('shows both hints for existing data without writing an override', async () => {
    await saveHomeNavigationPreferences(homeNavigationOwner(h.user as MobileUser), { teammatesCollapsed: true });
    h.set.mockClear();
    await render();
    expect(footers()).toEqual([false, true, true, false]);
    expect(cleared()).toBe('cleared');
    expect(h.set).not.toHaveBeenCalled();
    expect(home.teammatesCollapsed).toBe(true);
  });

  it.each(['tasks', 'inbox'] as const)('hides and restores task suggestions from the %s menu for both lists', async (mode) => {
    await render(mode);
    await press('hide.taskSuggestions', mode);
    for (const current of ['tasks', 'inbox'] as const) {
      await render(current);
      expect(footers()).toEqual([false, false, false, false]);
      expect(suggestions(0)).toBe('empty');
      expect(cleared()).toBe('cleared');
      expect(find(build(menuState(current)), 'hide.taskSuggestions')?.state).toBe('on');
    }
    await press('hide.taskSuggestions', mode);
    expect(footers()).toEqual([false, true, true, false]);
  });

  it('hides only the cleared hint and leaves filters, loading, folds and new pending tasks alone', async () => {
    await render('inbox');
    await press('hide.inboxClearedHint', 'inbox');
    expect(cleared()).toBeNull();
    expect(cleared({ narrowFiltered: true })).toBe('filterEmpty');
    expect(footers()).toEqual([false, true, true, false]);
    for (const patch of [{ pendingCount: 1 }, { loading: true }, { collapsed: true }]) expect(cleared(patch)).toBeNull();
    await press('hide.inboxClearedHint', 'inbox');
    expect(cleared()).toBe('cleared');
    expect(cleared({ pendingCount: 1 })).toBeNull();
    expect(cleared({ narrowFiltered: true })).toBe('filterEmpty');
  });

  it('restores the choice after a restart and keeps every account separate', async () => {
    const original = h.user as MobileUser;
    await render('inbox');
    await press('hide.taskSuggestions', 'inbox');
    await press('hide.inboxClearedHint', 'inbox');
    expect(await readHomeNavigationPreferences(home.owner)).toEqual(BOTH);
    // reset-modules: cold launch drops the module-scoped preference write queue and listeners while keeping saved choices
    vi.resetModules();
    const restarted = await import('@/session/homeViewPreferenceStore');
    expect(await restarted.readHomeNavigationPreferences(home.owner)).toEqual(BOTH);
    h.user = { ...original, id: `${original.id}-other` };
    await render('inbox');
    expect(hints().menu).toEqual(NONE);
    expect(cleared()).toBe('cleared');
    h.user = original;
    await remount('inbox');
    expect(hints().menu).toEqual(BOTH);
  });

  it('does not flash a hidden hint while an account is loading', async () => {
    const owner = homeNavigationOwner(h.user as MobileUser);
    await saveHomeNavigationPreferences(owner, BOTH);
    const raw = [...h.disk.values()][0]!;
    let finish!: (value: string) => void;
    h.get.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    await render('inbox');
    expect(home.hydrated).toBe(false);
    expect(footers()).toEqual([false, false, false, false]);
    expect(cleared()).toBeNull();
    await act(async () => finish(raw));
    expect(cleared()).toBeNull();
  });

  it('saves a choice made while loading to the account that made it', async () => {
    const first = homeNavigationOwner(h.user as MobileUser);
    let finish!: (value: null) => void;
    h.get.mockImplementationOnce(() => new Promise<null>(resolve => { finish = resolve; }));
    await render();
    let change!: Promise<void>;
    await act(async () => { change = home.setFooterHints({ taskSuggestionFooterDismissed: true }); });
    h.user = { ...(h.user as MobileUser), id: `second-${serial}` };
    await render();
    await act(async () => { finish(null); await change; });
    expect(hints().menu).toEqual(NONE);
    expect(await readHomeNavigationPreferences(home.owner)).toEqual({});
    expect(await readHomeNavigationPreferences(first)).toEqual({ taskSuggestionFooterDismissed: true });
  });

  it('falls back to showing hints when reading fails or takes too long', async () => {
    h.get.mockRejectedValueOnce(new Error('unavailable'));
    await render();
    expect(footers()).toEqual([false, true, true, false]);
    vi.useFakeTimers();
    h.user = { ...(h.user as MobileUser), id: `slow-${serial}` };
    h.get.mockImplementationOnce(() => new Promise<null>(() => undefined));
    await render();
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(footers()).toEqual([false, true, true, false]);
  });

  it('keeps the choice for this run when saving fails and can save the next one', async () => {
    await render('inbox');
    h.set.mockRejectedValueOnce(new Error('full'));
    await press('hide.inboxClearedHint', 'inbox');
    expect(cleared()).toBeNull();
    expect(await readHomeNavigationPreferences(home.owner)).toEqual({});
    await press('hide.taskSuggestions', 'inbox');
    expect(await readHomeNavigationPreferences(home.owner)).toEqual({ taskSuggestionFooterDismissed: true });
  });
});

describe('footer hint menu while preferences load', () => {
  const hintIds = ['hide.taskSuggestions', 'hide.inboxClearedHint'] as const;
  const lateCallback = (id: string, mode: Mode) => act(async () => {
    const state = menuState(mode);
    const patch = homeFooterHintActionPatch(id, state);
    if (patch) await home.setFooterHints(patch);
    expect(homeDisplayActionPatch(id, state)).toBeNull();
  });
  const holdRead = () => {
    let settle!: { resolve(value: string | null): void; reject(error: Error): void };
    h.get.mockImplementationOnce(() => new Promise<string | null>((resolve, reject) => { settle = { resolve, reject }; }));
    return { resolve: (value: string | null) => settle.resolve(value), reject: (error: Error) => settle.reject(error) };
  };

  it.each(['tasks', 'inbox'] as const)('offers no hint switch and drops late callbacks in %s until a switched account is read', async (mode) => {
    await render(mode);
    expect(hideIds(menuState(mode))).toContain('hide.taskSuggestions');
    h.user = { ...(h.user as MobileUser), id: `loading-${serial}` };
    const read = holdRead();
    await render(mode);
    expect(build(menuState(mode))).toEqual(build({ ...baseState, taskListMode: mode }));
    for (const id of [...hintIds, ...hintIds]) await lateCallback(id, mode);
    await act(async () => read.resolve(JSON.stringify(BOTH)));
    expect(h.set).not.toHaveBeenCalled();
    expect(hints().menu).toEqual(BOTH);
    expect(find(build(menuState(mode)), 'hide.taskSuggestions')?.state).toBe('on');
    await press('hide.taskSuggestions', mode);
    expect(hints().menu).toEqual({ ...BOTH, taskSuggestionFooterDismissed: false });
    await press('hide.taskSuggestions', mode);
    expect(hints().menu).toEqual(BOTH);
  });

  it.each(['saved', 'failed'] as const)('waits past the startup timeout for a %s read before offering switches', async (outcome) => {
    vi.useFakeTimers();
    const read = holdRead();
    await render('inbox');
    await act(async () => vi.advanceTimersByTimeAsync(2000));
    expect(home.hydrated).toBe(true);
    expect(footers()).toEqual([false, true, true, false]);
    expect(hints().menu).toEqual({});
    for (const id of hintIds) await lateCallback(id, 'inbox');
    await act(async () => { if (outcome === 'saved') read.resolve(JSON.stringify(BOTH)); else read.reject(new Error('unavailable')); });
    expect(h.set).not.toHaveBeenCalled();
    expect(hints().menu).toEqual(outcome === 'saved' ? BOTH : NONE);
    expect(cleared()).toBe(outcome === 'saved' ? null : 'cleared');
  });
});

describe('stored footer hints', () => {
  it('ignores values that are not booleans', () => {
    for (const value of ['true', 1, null, {}]) {
      expect(normalizeHomeNavigationPreferences({ taskSuggestionFooterDismissed: value, inboxClearedHintHidden: value })).toEqual({});
    }
    expect(normalizeHomeNavigationPreferences(NONE)).toEqual(NONE);
  });

  it('fits beside the longest teammate identity and ignores oversized data', async () => {
    const lastTeammate = {
      collectionId: 'c'.repeat(256), deviceId: 'd'.repeat(256), resourceId: 'r'.repeat(256), resourceKind: 'bot' as const,
    };
    const full = {
      ...BOTH, lastTeammate, teammatesCollapsed: true, teammatesViewMode: 'icons' as const,
      showCollapsedTeammateAvatars: false, inboxShowCollapsedTeammateAvatars: false,
    };
    await saveHomeNavigationPreferences('size-account', full);
    expect(await readHomeNavigationPreferences('size-account')).toEqual(full);
    const key = [...h.disk.keys()][0]!;
    h.disk.set(key, JSON.stringify({ ...BOTH, padding: 'x'.repeat(4096) }));
    expect(await readHomeNavigationPreferences('size-account')).toEqual({});
  });
});

describe('footer hint menu', () => {
  it('offers the cleared hint only in the inbox and summarizes what is hidden there', () => {
    const tasks: HomeDisplayMenuState = { ...baseState, taskListMode: 'tasks', ...BOTH };
    const inbox: HomeDisplayMenuState = { ...tasks, taskListMode: 'inbox' };
    expect(hideIds(tasks)).toContain('hide.taskSuggestions');
    expect(hideIds(tasks)).not.toContain('hide.inboxClearedHint');
    expect(hideIds(inbox).slice(-2)).toEqual(['hide.taskSuggestions', 'hide.inboxClearedHint']);
    expect(find(build(tasks), 'hide')?.subtitle).toBe(`${LABEL}.taskSuggestions`);
    expect(find(build(inbox), 'hide')?.subtitle)
      .toBe([`${LABEL}.taskSuggestions`, `${LABEL}.inboxClearedHint`].join('devices.list.menu.summarySeparator'));
    expect(find(build(inbox), 'hide.taskSuggestions')).toMatchObject({ state: 'on', keepPresented: true });
    expect(homeFooterHintActionPatch('hide.inboxClearedHint', tasks)).toBeNull();
  });

  it('keeps hints out of filters, reset and ordinary view preferences', () => {
    const inbox: HomeDisplayMenuState = { ...baseState, taskListMode: 'inbox', ...BOTH };
    expect(find(build(inbox), 'filter.reset')?.disabled).toBe(true);
    expect(find(build(inbox), 'filter')?.subtitle).toBe('devices.list.menu.summaryNone');
    expect(homeFooterHintActionPatch('filter.reset', inbox)).toBeNull();
    expect(homeDisplayActionPatch('filter.reset', inbox)).not.toHaveProperty('taskSuggestionFooterDismissed');
    for (const id of ['hide.taskSuggestions', 'hide.inboxClearedHint']) expect(homeDisplayActionPatch(id, inbox)).toBeNull();
    expect(homeFooterHintActionPatch('hide.im', inbox)).toBeNull();
  });
});

describe('platform and account boundaries', () => {
  it.each(['tasks', 'inbox'] as const)('hides and restores only task suggestions from the Android %s menu', async (mode) => {
    await saveHomeNavigationPreferences(homeNavigationOwner(h.user as MobileUser), { inboxClearedHintHidden: true });
    await render(mode);
    expect(footers('android')).toEqual([false, true, true, false]);
    expect(hideIds(menuState(mode, 'android')).slice(-1)).toEqual(['hide.taskSuggestions']);
    await press('hide.taskSuggestions', mode, 'android');
    await remount(mode);
    expect(footers('android')).toEqual([false, false, false, false]);
    expect(suggestions(0)).toBe('empty');
    expect(find(build(menuState(mode, 'android')), 'hide.taskSuggestions')?.state).toBe('on');
    expect(cleared({}, 'android')).toBe('cleared');
    expect(homeFooterHintActionPatch('hide.inboxClearedHint', menuState(mode, 'android'))).toBeNull();
    expect(await readHomeNavigationPreferences(home.owner)).toEqual(BOTH);
    await press('hide.taskSuggestions', mode, 'android');
    expect(footers('android')).toEqual([false, true, true, false]);
  });

  it('does not flash hidden Android suggestions or drop the cleared hint while an account is loading', async () => {
    await saveHomeNavigationPreferences(homeNavigationOwner(h.user as MobileUser), BOTH);
    const raw = [...h.disk.values()][0]!;
    let finish!: (value: string) => void;
    h.get.mockImplementationOnce(() => new Promise<string>(resolve => { finish = resolve; }));
    await render('inbox');
    expect(home.hydrated).toBe(false);
    expect(footers('android')).toEqual([false, false, false, false]);
    expect(cleared({}, 'android')).toBe('cleared');
    expect(hints('android').menu).toEqual({});
    await act(async () => finish(raw));
    expect(footers('android')).toEqual([false, false, false, false]);
    expect(cleared({}, 'android')).toBe('cleared');
  });

  it('leaves other platforms unchanged even with stored choices', async () => {
    await saveHomeNavigationPreferences(homeNavigationOwner(h.user as MobileUser), BOTH);
    await render('inbox');
    expect(footers('web')).toEqual([false, true, true, false]);
    expect(cleared({}, 'web')).toBe('cleared');
    expect(hints('web').menu).toEqual({});
  });

  it('shows hints without offering an unsavable switch when there is no account', async () => {
    h.user = null;
    await render('inbox');
    expect(hints().menu).toEqual({});
    expect(footers()).toEqual([false, true, true, false]);
    expect(cleared()).toBe('cleared');
  });
});
