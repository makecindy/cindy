// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { headerShortcuts, useTaskShortcuts, type TaskShortcut } from '../session/taskShortcuts';

const entry = (icon: TaskShortcut['icon'], id: string = icon): TaskShortcut =>
  ({ icon, id, label: id, onPress: vi.fn() });
const desktop = entry('desktop'), files = entry('files'), game = entry('gamepad'), screen = entry('screen');
const all = [desktop, game, screen, files];

it('shows at most two different icons and leaves disabled or duplicate choices out of the header', () => {
  expect(headerShortcuts([desktop, files])).toEqual([desktop, files]);
  expect(headerShortcuts([desktop, { ...files, disabled: true }])).toEqual([desktop]);
  expect(headerShortcuts(all)).toEqual([game, screen]);
  expect(headerShortcuts([desktop, game, entry('gamepad', 'other'), files])).toEqual([desktop, game]);
});

it('keeps the last choice when several new shortcuts arrive and drops stale ones', () => {
  const last = { available: [desktop.id, files.id], used: [files.id, desktop.id] };
  expect(headerShortcuts(all, last)).toEqual([game, files]);
  expect(headerShortcuts([desktop, screen], last)).toEqual([desktop, screen]);
});

it('promotes selections in the same task only, de-duplicates menu IDs and restores recency on return', () => {
  const { result, rerender } = renderHook((scope: string) => useTaskShortcuts(scope, [...all, game]), { initialProps: 'A' });
  expect(result.current.actions).toHaveLength(4);
  const click = (id: string) => act(() => result.current.actions.find(item => item.id === id)!.onPress());
  click('screen'); click('files');
  expect(result.current.header.map(item => item.id)).toEqual(['screen', 'files']);
  rerender('B');
  expect(result.current.header.map(item => item.id)).toEqual(['gamepad', 'screen']);
  rerender('A');
  expect(result.current.header.map(item => item.id)).toEqual(['screen', 'files']);
  click('desktop');
  expect(result.current.header.map(item => item.id)).toEqual(['desktop', 'files']);
});
