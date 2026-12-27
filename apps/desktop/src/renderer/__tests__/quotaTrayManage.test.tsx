// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { MenubarView } from '../../shared/menubarQuota';
import { Manage } from '../quota-tray-pages';

const view = (hidden: string[] = []) => ({
  locale: 'en', strings: { moveUp: 'Up', moveDown: 'Down', showSource: 'Show {{name}}' },
  manage: ['a', 'b', 'c'].map(id => ({ id, logoSvg: '', title: id, subtitle: '', value: '', hidden: hidden.includes(id) })),
  settings: { order: [], hidden, shown: [], lowAlert: true, privacy: false, scope: 'all', currency: 'auto' },
}) as unknown as MenubarView;

function mount(hidden?: string[]) {
  const bridge = { updateSettings: vi.fn(), setSourceVisible: vi.fn(), moveSource: vi.fn() };
  Object.assign(window, { quotaTray: bridge });
  const { rerender } = render(<Manage view={view(hidden)}/>);
  return {
    bridge,
    box: (id: string) => screen.getByRole('checkbox', { name: `Show ${id}` }) as HTMLInputElement,
    reply: (next: string[]) => rerender(<Manage view={view(next)}/>),
  };
}

afterEach(cleanup);

it('sends one source per click, so clicks before the reply do not overwrite each other', () => {
  const t = mount();
  for (const id of ['a', 'b', 'c']) fireEvent.click(t.box(id));
  expect(t.bridge.setSourceVisible.mock.calls).toEqual([['a', false], ['b', false], ['c', false]]);
  expect(t.bridge.updateSettings).not.toHaveBeenCalled();
});

it('follows the reply, including one that undoes the click', () => {
  const t = mount();
  fireEvent.click(t.box('a'));
  t.reply([]);
  expect(t.box('a').checked).toBe(true);
  fireEvent.click(t.box('a'));
  t.reply(['a']);
  expect(t.box('a').checked).toBe(false);
  fireEvent.click(t.box('a'));
  expect(t.bridge.setSourceVisible).toHaveBeenLastCalledWith('a', true);
});

it('does not send a hide for the last visible source', () => {
  const t = mount(['a', 'b']);
  fireEvent.click(t.box('c'));
  expect(t.bridge.setSourceVisible).not.toHaveBeenCalled();
});

it('sends one step per move', () => {
  const t = mount();
  fireEvent.click(screen.getAllByRole('button', { name: 'Down' })[0]!);
  fireEvent.click(screen.getAllByRole('button', { name: 'Up' })[2]!);
  expect(t.bridge.moveSource.mock.calls).toEqual([['a', 1], ['c', -1]]);
  expect(t.bridge.updateSettings).not.toHaveBeenCalled();
});
