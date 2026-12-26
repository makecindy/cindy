// @vitest-environment jsdom
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', async (importOriginal) => ({
  ...await importOriginal<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { WorkGroupBlock, type WorkGroupChild } from '@/components/chat/WorkGroupBlock';
import { __test_internals as expandMemory } from '@/hooks/useExpandedBlockMemory';

const childItems: WorkGroupChild[] = [
  { kind: 'rendered', key: 'task-task-a', renderNode: () => createElement('div', { 'data-testid': 'subtask' }, 'subtask') },
  { kind: 'rendered', key: 'msg-progress', renderNode: () => createElement('div', { 'data-testid': 'progress' }, 'progress') },
];

function journal(pinnedKeys: readonly string[], isStreaming = false) {
  return createElement(WorkGroupBlock, {
    pluginUi: EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES,
    blockId: 'work:journal-msg-u',
    journal: true,
    isStreaming,
    durationMs: 1_000,
    childItems,
    pinnedKeys,
  });
}

beforeEach(() => {
  expandMemory.reset();
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('keeps a running subtask visible while collapsed, then folds it away and shows all details when expanded', async () => {
  const view = render(journal(['task-task-a']));
  const header = () => view.container.querySelector<HTMLButtonElement>('button[data-scroll-disclosure-header]')!;

  expect(header().getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByTestId('subtask')).toBeTruthy();
  expect(screen.queryByTestId('progress')).toBeNull();

  fireEvent.click(header());
  expect(screen.getByTestId('subtask')).toBeTruthy();
  expect(screen.getByTestId('progress')).toBeTruthy();

  fireEvent.click(header());
  expect(header().getAttribute('aria-expanded')).toBe('false');
  expect(screen.getByTestId('subtask')).toBeTruthy();
  expect(screen.queryByTestId('progress')).toBeNull();

  view.rerender(journal([]));
  await waitFor(() => expect(screen.queryByTestId('subtask')).toBeNull());

  fireEvent.click(header());
  expect(screen.getByTestId('subtask')).toBeTruthy();
  expect(screen.getByTestId('progress')).toBeTruthy();
});
