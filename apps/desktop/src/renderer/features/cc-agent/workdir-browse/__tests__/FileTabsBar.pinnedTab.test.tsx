// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactElement }) => children,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), warning: vi.fn(), success: vi.fn() } }));

import { FileTabsBar } from '../FileTabsBar';
import { addTab as storeAddTab } from '../lib/openTabsStore';

const WORKDIR = '/synthetic-project';

const PINNED = {
  label: 'app.ts',
  tooltip: 'src/app.ts',
  statusLetter: 'M',
  statusLabel: 'Modified',
  statusTone: 'modified' as const,
};

function renderBar(props: Partial<React.ComponentProps<typeof FileTabsBar>> = {}) {
  const onClosePinnedTab = vi.fn();
  render(
    <FileTabsBar
      workdir={WORKDIR}
      activePath="a.ts"
      onActivate={vi.fn()}
      onClear={vi.fn()}
      pinnedTab={PINNED}
      onClosePinnedTab={onClosePinnedTab}
      pinnedTrailing={<button type="button">tools</button>}
      {...props}
    />,
  );
  return { onClosePinnedTab };
}

beforeEach(() => localStorage.clear());
afterEach(cleanup);

describe('FileTabsBar pinned diff tab', () => {
  it('renders the pinned tab with its file name and colored status letter', () => {
    renderBar();
    expect(screen.getByText('app.ts')).toBeTruthy();
    const letter = screen.getByText('M');
    expect(letter.getAttribute('aria-hidden')).toBe('true');
    expect(letter.parentElement?.className).toContain('text-[var(--warning-fg)]');
    expect(screen.getByText('Modified').className).toContain('sr-only');
  });

  it('closes the pinned tab on request and keeps it out of the draggable tabs', () => {
    storeAddTab(WORKDIR, 'a.ts');
    const { onClosePinnedTab } = renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.workdirBrowse.changes.closeTab' }));
    expect(onClosePinnedTab).toHaveBeenCalledTimes(1);
    const pinned = screen.getByText('app.ts').closest('div.cursor-default');
    expect(pinned).not.toBeNull();
    expect(pinned?.getAttribute('draggable')).not.toBe('true');
    expect(screen.getByRole('button', { name: /tools/ })).toBeTruthy();
  });

  it('keeps every normal tab inactive while the pinned tab is shown', () => {
    storeAddTab(WORKDIR, 'a.ts');
    storeAddTab(WORKDIR, 'b.ts');
    renderBar({ activePath: null });
    for (const name of ['a.ts', 'b.ts']) {
      const tab = screen.getByText(name).closest('div.group\\/tab');
      expect(tab?.className).not.toMatch(/(?:^|\s)bg-\[var\(--chat-input-chip-bg\)\]/);
    }
  });

  it('renders the pinned tab even when no file tab is open', () => {
    renderBar({ onToggleChatRail: undefined, pinnedTrailing: null });
    expect(screen.getByText('app.ts')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /tools/ })).toBeNull();
  });

  it('falls back to the neutral tone and hides the letter when there is no status', () => {
    renderBar({ pinnedTab: { label: 'Changes', tooltip: 'Changes', statusLetter: null, statusLabel: null } });
    expect(screen.getByText('Changes')).toBeTruthy();
    expect(screen.queryByText('M')).toBeNull();
  });

  it('stays a normal tab bar without a pinned tab', () => {
    storeAddTab(WORKDIR, 'a.ts');
    renderBar({ pinnedTab: null, onClosePinnedTab: undefined, pinnedTrailing: null });
    expect(screen.queryByText('app.ts')).toBeNull();
    expect(screen.queryByRole('button', { name: 'ccAgent.workdirBrowse.changes.closeTab' })).toBeNull();
    expect(screen.getByText('a.ts').closest('div.group\\/tab')?.className).toContain('bg-[var(--chat-input-chip-bg)]');
  });

  it('uses the diff tones for added and deleted files', () => {
    renderBar({ pinnedTab: { ...PINNED, statusLetter: 'D', statusTone: 'deleted' } });
    expect(screen.getByText('D').parentElement?.className).toContain('text-[var(--diff-del-fg)]');
    cleanup();
    renderBar({ pinnedTab: { ...PINNED, statusLetter: 'U', statusTone: 'added' } });
    expect(screen.getByText('U').parentElement?.className).toContain('text-[var(--diff-add-fg)]');
  });
});
