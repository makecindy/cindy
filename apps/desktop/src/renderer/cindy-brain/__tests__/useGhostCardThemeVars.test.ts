import { describe, expect, it, vi } from 'vitest';

import { createGhostCardThemeVarsStore } from '../useGhostCardThemeVars';

function mockObserve() {
  const state = { starts: 0, stops: 0, fire: (): void => {} };
  const observe = (onChange: () => void) => {
    state.starts++;
    state.fire = onChange;
    return () => {
      state.stops++;
    };
  };
  return { state, observe };
}

describe('createGhostCardThemeVarsStore · 卡片主题变量外部 store', () => {
  it('getSnapshot 惰性首算,返回构建器结果', () => {
    const build = vi.fn(() => ':root { --surface: #fff; }');
    const store = createGhostCardThemeVarsStore(build, () => () => {});
    expect(build).not.toHaveBeenCalled();
    expect(store.getSnapshot()).toBe(':root { --surface: #fff; }');
    expect(build).toHaveBeenCalledTimes(1);
    store.getSnapshot();
    expect(build).toHaveBeenCalledTimes(1);
  });

  it('首个订阅者才起 observer,订阅者清空后收工', () => {
    const { state, observe } = mockObserve();
    const store = createGhostCardThemeVarsStore(() => 'x', observe);
    const un1 = store.subscribe(() => {});
    expect(state.starts).toBe(1);
    const un2 = store.subscribe(() => {});
    expect(state.starts).toBe(1);
    un1();
    expect(state.stops).toBe(0);
    un2();
    expect(state.stops).toBe(1);
  });

  it('token 变了才广播,没变不惊动订阅者', () => {
    let css = 'a';
    const { state, observe } = mockObserve();
    const store = createGhostCardThemeVarsStore(() => css, observe);
    store.getSnapshot();
    const cb = vi.fn();
    store.subscribe(cb);
    expect(cb).not.toHaveBeenCalled();
    state.fire();
    expect(cb).not.toHaveBeenCalled();
    css = 'b';
    state.fire();
    expect(cb).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toBe('b');
  });

  it('重订阅补算:全下线期间换过主题,新订阅者拿到当前值', () => {
    let css = 'light';
    const { state, observe } = mockObserve();
    const store = createGhostCardThemeVarsStore(() => css, observe);
    const un = store.subscribe(() => {});
    expect(store.getSnapshot()).toBe('light');
    un();
    css = 'dark';
    const cb = vi.fn();
    store.subscribe(cb);
    expect(cb).toHaveBeenCalledTimes(1);
    expect(store.getSnapshot()).toBe('dark');
  });
});
