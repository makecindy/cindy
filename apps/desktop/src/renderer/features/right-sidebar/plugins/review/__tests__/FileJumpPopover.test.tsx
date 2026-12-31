// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { FileDiff } from '@/lib/gitReview.types';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { FileJumpPopover } from '../ReviewTabBody';

const diff = (path: string) => ({ id: path, path, source: 'unstaged', status: 'modified', kind: 'text', hunks: [] }) as unknown as FileDiff;
const selected = () => screen.getAllByRole('option').findIndex((row) => row.getAttribute('aria-selected') === 'true');

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([
  ['isComposing', { isComposing: true }],
  ['key code 229', { keyCode: 229 }],
])('leaves arrows, Enter and Escape to the input method while composing (%s)', async (_name, composing) => {
  const onSelectFile = vi.fn();
  render(<FileJumpPopover diffs={['docs/a.md', 'src/main.ts', 'src/maintain.ts'].map(diff)} onSelectFile={onSelectFile} />);
  fireEvent.click(screen.getByRole('button'));
  const input = await screen.findByLabelText('rightSidebar.review.fileJump.placeholder');
  fireEvent.change(input, { target: { value: 'ma' } });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  expect(selected()).toBe(1);

  for (const key of ['ArrowDown', 'ArrowUp', 'Enter', 'Escape']) fireEvent.keyDown(input, { key, ...composing });
  expect(input.isConnected).toBe(true);
  expect(selected()).toBe(1);
  expect(onSelectFile).not.toHaveBeenCalled();

  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onSelectFile).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ path: 'src/maintain.ts' }));
  expect(input.isConnected).toBe(false);

  fireEvent.click(screen.getByRole('button'));
  fireEvent.keyDown(await screen.findByLabelText('rightSidebar.review.fileJump.placeholder'), { key: 'Escape' });
  expect(screen.queryByLabelText('rightSidebar.review.fileJump.placeholder')).toBeNull();
});
