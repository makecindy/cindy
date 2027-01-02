// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HomeViewSession } from '@/session/homeViewSession';
import { useStableHomeSections, type HomeDisplayOrder } from '@/session/homeStableOrder';
import { buildHomeSections, type HomeSection } from '@/session/homeSections';
import type { MobileHomePresentation, MobileHomeProjectGroup } from '@/session/mobileHome';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));

function projects(...ids: string[]): HomeSection[] {
  return buildHomeSections({ pinned: [], chats: [], projects: ids.map((id, index) => ({
    key: id, title: id, sessions: [], latestActivityAt: `2026-11-${20 - index}T00:00:00Z`,
  } as unknown as MobileHomeProjectGroup)) } as unknown as MobileHomePresentation, true, false);
}
let root: Root;
afterEach(() => { if (root) act(() => root.unmount()); });

function setup(seed: HomeDisplayOrder | null = null) {
  const node = document.createElement('div');
  root = createRoot(node);
  let result: HomeSection[] = [];
  let input = { collapsedGroups: [] as string[], sections: projects('a', 'b'), scope: 'all', revision: 0, ready: true, settled: false, cacheRestorePending: false, visible: true,
    session: new HomeViewSession(), seed, onCommit: vi.fn() };
  function View() { result = useStableHomeSections(input); return null; }
  const render = (patch: Partial<typeof input> = {}) => { input = { ...input, ...patch }; act(() => root.render(<View />)); };
  const remount = () => {
    act(() => root.unmount());
    root = createRoot(node);
    render();
  };
  render();
  return { render, remount, keys: () => result.find(s => s.key === 'main')?.data.map(row => row.key) ?? [],
    result: () => result, input: () => input };
}
const keys = (...ids: string[]) => projects(...ids)[0].data.map(row => row.key);

describe('Home display order during incremental loading', () => {
  it('restores cached order, keeps positions across activity/host-order updates and appends discoveries with fresh data', () => {
    const app = setup({ scope: 'all', keys: keys('b', 'a') });
    expect(app.keys()).toEqual(keys('b', 'a'));
    const latest = projects('c', 'a', 'b');
    app.render({ sections: latest });
    expect(app.keys()).toEqual(keys('b', 'a', 'c'));
    expect(app.result()[0].data[0]).toBe(latest[0].data[2]);
    app.render({ sections: projects('c', 'b') });
    expect(app.keys()).toEqual(keys('b', 'c'));
  });

  it('waits for startup preferences and cache before committing the first order', () => {
    const app = setup();
    const session = new HomeViewSession();
    app.render({ session, ready: false });
    expect(app.keys()).toEqual([]);
    expect(session.has('displayOrder')).toBe(false);
    app.render({ ready: true, seed: { scope: 'all', keys: keys('b', 'a') } });
    expect(app.keys()).toEqual(keys('b', 'a'));
  });

  it('shows live rows without committing over unseen cached rows during restore', () => {
    const app = setup();
    const session = new HomeViewSession();
    const seed = { scope: 'all', keys: keys('b', 'a') };
    const onCommit = vi.fn();
    app.render({ session, seed, onCommit, sections: projects('a'), cacheRestorePending: true });
    expect(app.keys()).toEqual(keys('a'));
    expect(onCommit).not.toHaveBeenCalled();
    expect(session.has('displayOrder')).toBe(false);
    app.render({ sections: projects('a', 'b'), cacheRestorePending: false, settled: true });
    expect(app.keys()).toEqual(seed.keys);
    expect(onCommit).toHaveBeenCalledWith(seed);
  });

  it('does not erase the cached order while the device projection is still empty', () => {
    const app = setup();
    app.render({ session: new HomeViewSession(), sections: [], seed: { scope: 'all', keys: keys('b', 'a') } });
    app.render({ sections: projects('a', 'b') });
    expect(app.keys()).toEqual(keys('b', 'a'));
    app.render({ sections: [], settled: true });
    app.render({ sections: projects('a', 'b') });
    expect(app.keys()).toEqual(keys('a', 'b'));
  });

  it('uses current sort once on refresh/manual reorder and once on returning to the list', () => {
    const app = setup();
    app.render({ sections: projects('b', 'a') });
    expect(app.keys()).toEqual(keys('a', 'b'));
    app.render({ revision: 1 });
    expect(app.keys()).toEqual(keys('b', 'a'));
    app.render({ visible: false, sections: projects('a', 'b') });
    app.render({ visible: true });
    expect(app.keys()).toEqual(keys('a', 'b'));
    app.render({ sections: projects('b', 'a') });
    expect(app.keys()).toEqual(keys('a', 'b'));
  });

  it('isolates device/filter scopes and account view sessions; late seeds cannot displace visible rows', () => {
    const app = setup();
    app.render({ sections: projects('b', 'a'), seed: { scope: 'all', keys: keys('b', 'a') } });
    expect(app.keys()).toEqual(keys('a', 'b'));
    app.render({ scope: 'computer-b' });
    expect(app.keys()).toEqual(keys('b', 'a'));
    app.render({ session: new HomeViewSession(), sections: projects('a', 'b'), seed: null });
    expect(app.keys()).toEqual(keys('a', 'b'));
  });

  it('applies current candidates after a drawer unmount/remount, but restores a cold-start seed', () => {
    const app = setup({ scope: 'all', keys: keys('b', 'a') });
    expect(app.keys()).toEqual(keys('b', 'a'));
    app.remount();
    expect(app.keys()).toEqual(keys('a', 'b'));
    app.render({ sections: projects('b', 'a') });
    expect(app.keys()).toEqual(keys('a', 'b'));
    app.render({ sections: [] });
    app.remount();
    app.render({ sections: projects('a', 'b') });
    expect(app.keys()).toEqual(keys('a', 'b'));
  });

  it('preserves settled device order while folded even when activity reorders the candidates', () => {
    const app = setup();
    const device = (...ids: string[]) => ({ ...projects(...ids)[0], key: 'device:mac', title: 'Mac' });
    const other = { ...projects('c')[0], key: 'device:pc', title: 'PC' };
    app.render({ sections: [device('a', 'b'), other], settled: true });
    app.render({ sections: [device('b', 'a'), other], collapsedGroups: ['device:mac'] });
    expect(app.result().map(section => section.data.length)).toEqual([0, 1]);
    app.render({ collapsedGroups: [] });
    expect(app.result()[0].data.map(row => row.key)).toEqual(keys('a', 'b'));
  });

  it('keeps a hidden single-device section expanded after a previous collapse', () => {
    const app = setup();
    const hidden = { ...projects('a', 'b')[0], key: 'device:mac', title: null };
    app.render({ sections: [hidden], settled: true, collapsedGroups: ['device:mac'] });
    expect(app.result()[0].data).toHaveLength(2);
  });

  it('keeps device sections in place across presence changes until an explicit refresh', () => {
    const app = setup();
    const device = (id: string) => ({ ...projects(id)[0], key: 'device:' + id });
    const [mac, pc, laptop] = ['mac', 'pc', 'laptop'].map(device);
    const pinned = { key: 'pinned', title: 'Pinned', data: [] };
    const displayed = () => app.result().map(section => section.key);
    app.render({ sections: [pinned, mac, pc], settled: true });
    const offlineMac = { ...mac, title: 'Offline Mac' };
    app.render({ sections: [pinned, laptop, pc, offlineMac], collapsedGroups: [mac.key] });
    expect(displayed()).toEqual([pinned.key, mac.key, pc.key, laptop.key]);
    expect(app.result()[1]).toMatchObject({ title: 'Offline Mac', data: [] });
    app.render({ sections: [pinned, laptop, offlineMac], collapsedGroups: [] });
    expect(displayed()).toEqual([pinned.key, mac.key, laptop.key]);
    app.render({ revision: 1 });
    expect(displayed()).toEqual([pinned.key, laptop.key, mac.key]);
  });

  it('keeps pinned sections independent and does not persist again on content-only updates', () => {
    const app = setup();
    const onCommit = app.input().onCommit;
    const pinned = { key: 'pinned', title: 'Pinned', data: [] };
    app.render({ sections: [pinned, ...projects('b', 'a')] });
    expect(app.result()[0]).toBe(pinned);
    expect(app.keys()).toEqual(keys('a', 'b'));
    expect(onCommit).toHaveBeenCalledTimes(1);
  });
});
