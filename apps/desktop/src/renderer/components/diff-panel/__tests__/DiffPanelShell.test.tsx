// @vitest-environment jsdom

import { cleanup, fireEvent, render } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DiffPanelShell } from '../DiffPanelShell';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/hooks/useReducedMotion', () => ({
  useReducedMotion: () => true,
}));

const STORAGE_KEY = 'diff-panel-shell:test-width';

function renderShell(overrides: Partial<Parameters<typeof DiffPanelShell>[0]> = {}) {
  const onClose = overrides.onClose ?? vi.fn();
  const props: Parameters<typeof DiffPanelShell>[0] = {
    open: true,
    onClose,
    variant: 'drawer',
    ariaLabel: 'Diff panel',
    title: 'Diff',
    defaultWidth: 480,
    storageKey: STORAGE_KEY,
    children: createElement('div', null, 'body'),
    ...overrides,
  };
  return {
    onClose,
    props,
    ...render(createElement(DiffPanelShell, props)),
  };
}

describe('DiffPanelShell resize listener dispose boundary', () => {
  afterEach(() => {
    cleanup();
    document.body.style.userSelect = '';
    document.body.style.cursor = '';
    window.localStorage.removeItem(STORAGE_KEY);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('拖拽面板宽度中途卸载组件时，立即移除 window 监听并恢复 body 样式', () => {
    const view = renderShell();
    const handle = view.container.querySelector('hr')!;
    fireEvent.mouseDown(handle, { clientX: 600 });
    expect(document.body.style.userSelect).toBe('none');
    expect(document.body.style.cursor).toBe('col-resize');

    view.unmount();

    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.cursor).toBe('');
    fireEvent.mouseMove(window, { clientX: 400, buttons: 1 });
    fireEvent.mouseUp(window, { clientX: 400 });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('拖拽面板宽度中途关闭或切为浮动模式时，立即结束拖拽并清理监听', () => {
    const view = renderShell();
    const handle = view.container.querySelector('hr')!;
    fireEvent.mouseDown(handle, { clientX: 600 });
    expect(document.body.style.cursor).toBe('col-resize');

    view.rerender(createElement(DiffPanelShell, { ...view.props, open: false }));

    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.cursor).toBe('');
    fireEvent.mouseMove(window, { clientX: 420, buttons: 1 });
    fireEvent.mouseUp(window, { clientX: 420 });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();

    view.rerender(createElement(DiffPanelShell, { ...view.props, open: true, variant: 'drawer' }));
    fireEvent.mouseDown(view.container.querySelector('hr')!, { clientX: 600 });
    expect(document.body.style.cursor).toBe('col-resize');

    view.rerender(createElement(DiffPanelShell, { ...view.props, open: true, variant: 'floating' }));

    expect(document.body.style.userSelect).toBe('');
    expect(document.body.style.cursor).toBe('');
    fireEvent.mouseUp(window, { clientX: 420 });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('拖拽面板宽度中途窗口失焦或切后台时，立即结束拖拽并恢复原 body 样式', () => {
    document.body.style.userSelect = 'text';
    document.body.style.cursor = 'pointer';
    const view = renderShell();
    const handle = view.container.querySelector('hr')!;

    fireEvent.mouseDown(handle, { clientX: 600 });
    expect(document.body.style.userSelect).toBe('none');
    expect(document.body.style.cursor).toBe('col-resize');

    fireEvent(window, new Event('blur'));
    expect(document.body.style.userSelect).toBe('text');
    expect(document.body.style.cursor).toBe('pointer');
    fireEvent.mouseUp(window, { clientX: 450 });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();

    fireEvent.mouseDown(handle, { clientX: 600 });
    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(document.body.style.userSelect).toBe('text');
    expect(document.body.style.cursor).toBe('pointer');
    fireEvent.mouseUp(window, { clientX: 450 });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it('拖拽移动时按键已松开(buttons 0)或重复按下不会残留旧监听且不覆盖原样式', () => {
    document.body.style.cursor = 'default';
    const view = renderShell();
    const handle = view.container.querySelector('hr')!;

    fireEvent.mouseDown(handle, { clientX: 600 });
    fireEvent.mouseDown(handle, { clientX: 590 });
    fireEvent.mouseMove(window, { clientX: 500, buttons: 0 });
    expect(document.body.style.cursor).toBe('default');
    expect(document.body.style.userSelect).toBe('');
    fireEvent.mouseUp(window, { clientX: 500 });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBeNull();
  });
});
