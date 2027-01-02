// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { i18n } from '@/i18n';
import { FileTabsBar } from '../FileTabsBar';
import { addTab, getTabs, removeTab } from '../lib/openTabsStore';

const originalTabs = ['a.txt', 'b.txt', 'c.txt'] as const;

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function tabsBar(workdir: string, activePath: string) {
  return <FileTabsBar workdir={workdir} activePath={activePath} onActivate={vi.fn()} onClear={vi.fn()} />;
}

function startDraggingMiddleToFront() {
  for (const [index, name] of originalTabs.entries()) {
    const tab = screen.getByText(name, { exact: true }).parentElement!;
    vi.spyOn(tab, 'getBoundingClientRect').mockReturnValue(new DOMRect(index * 100, 0, 100, 32));
  }
  fireEvent.mouseDown(screen.getByText('b.txt', { exact: true }), { button: 0, clientX: 150, clientY: 20 });
  fireEvent.mouseMove(window, { buttons: 1, clientX: 5, clientY: 20 });
  expect(screen.getAllByText('b.txt', { exact: true })).toHaveLength(2);
}

function finishDrop() {
  fireEvent.mouseUp(window, { button: 0, clientX: 5, clientY: 20 });
}

it.each([
  'no interruption', 'escape', 'removed preceding tab', 'removed during release',
  'switched workspace', 'window blur', 'unmounted component',
] as const)('keeps document tab drag anchored to the original list (%s)', async (scenario) => {
  await i18n.changeLanguage('en');
  const workdir = '/doc-drag-' + scenario;
  for (const path of originalTabs) addTab(workdir, path);
  const view = render(tabsBar(workdir, 'b.txt'));
  startDraggingMiddleToFront();
  let otherWorkdir: string | undefined;

  if (scenario === 'escape') {
    fireEvent.keyDown(document.body, { key: 'Escape', code: 'Escape' });
  } else if (scenario === 'removed preceding tab') {
    act(() => { removeTab(workdir, 'a.txt'); });
  } else if (scenario === 'switched workspace') {
    otherWorkdir = '/doc-drag-new-workspace';
    addTab(otherWorkdir, 'new-one.txt');
    addTab(otherWorkdir, 'new-two.txt');
    view.rerender(tabsBar(otherWorkdir, 'new-one.txt'));
    expect(screen.getByText('new-one.txt', { exact: true })).toBeTruthy();
  } else if (scenario === 'window blur') {
    fireEvent.blur(window);
  } else if (scenario === 'unmounted component') {
    view.unmount();
  }

  if (scenario === 'removed during release') {
    act(() => {
      removeTab(workdir, 'a.txt');
      finishDrop();
    });
  } else {
    finishDrop();
  }

  if (scenario === 'no interruption') {
    expect(getTabs(workdir)).toEqual(['b.txt', 'a.txt', 'c.txt']);
  } else if (scenario === 'removed preceding tab' || scenario === 'removed during release') {
    expect(getTabs(workdir)).toEqual(['b.txt', 'c.txt']);
  } else {
    expect(getTabs(workdir)).toEqual(originalTabs);
  }
  if (otherWorkdir) {
    expect(getTabs(otherWorkdir)).toEqual(['new-one.txt', 'new-two.txt']);
    expect(screen.queryByText('b.txt', { exact: true })).toBeNull();
  } else if (scenario !== 'unmounted component') {
    expect(screen.getAllByText('b.txt', { exact: true })).toHaveLength(1);
  }
});
