// @vitest-environment jsdom

import type { ReactNode } from 'react';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SidebarInlineSearch } from '../SidebarInlineSearch';
import type { useConversationSearch } from '../ConversationSearchBox';
import { handleSidebarBlankContextMenuEvent } from '../sidebarBlankContextMenu';

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('../ConversationSearchBox', () => ({
  PinnedSearchChip: () => null,
  SearchFilterMenu: () => null,
}));

function makeSearch(): ReturnType<typeof useConversationSearch> {
  return {
    pinnedOnly: false,
    lockedProjectKey: null,
    lockedSessionGroupName: null,
    lockedProjectName: null,
    trimmed: '',
    query: '',
    resume: vi.fn(),
    setQuery: vi.fn(),
    clearLock: vi.fn(),
    matchAll: false,
    statusFilter: 'all',
    agentFilter: 'all',
    lastActivityFilter: 'all',
    projectSelection: 'all',
    sortBy: 'recency',
    activeFilterCount: 0,
    setMatchAll: vi.fn(),
    setStatusFilter: vi.fn(),
    setAgentFilter: vi.fn(),
    setLastActivityFilter: vi.fn(),
    setProjectSelection: vi.fn(),
    setSortBy: vi.fn(),
    resetFilters: vi.fn(),
  } as unknown as ReturnType<typeof useConversationSearch>;
}

function SidebarScrollSurface({ children }: { children: ReactNode }) {
  const [organizeMenuPos, setOrganizeMenuPos] = useState<{ x: number; y: number } | null>(null);
  return (
    <>
      <div
        data-testid="sidebar-scroll"
        onContextMenu={(event) => {
          handleSidebarBlankContextMenuEvent(event, () => {
            setOrganizeMenuPos({ x: event.clientX, y: event.clientY });
          });
        }}
      >
        {children}
      </div>
      {organizeMenuPos ? <div role="menu" data-testid="organize-menu" /> : null}
    </>
  );
}

afterEach(cleanup);

describe('sidebar blank context menu', () => {
  it('keeps the native context menu for the inline search input and does not open the organize menu', () => {
    render(
      <SidebarScrollSurface>
        <SidebarInlineSearch search={makeSearch()} allKnownProjects={[]} openSignal={1} />
      </SidebarScrollSurface>,
    );
    const input = screen.getByRole('textbox', { name: 'ccAgent.search.placeholder' });
    expect(fireEvent.contextMenu(input, { clientX: 120, clientY: 48 })).toBe(true);
    expect(screen.queryByTestId('organize-menu')).toBeNull();
  });

  it('keeps the native context menu for editable content inside the sidebar', () => {
    render(
      <SidebarScrollSurface>
        <div data-testid="editable-host" contentEditable="true" suppressContentEditableWarning>
          <span data-testid="editable-text">text</span>
        </div>
        <textarea data-testid="sidebar-textarea" />
      </SidebarScrollSurface>,
    );
    expect(fireEvent.contextMenu(screen.getByTestId('editable-text'))).toBe(true);
    expect(fireEvent.contextMenu(screen.getByTestId('sidebar-textarea'))).toBe(true);
    expect(screen.queryByTestId('organize-menu')).toBeNull();
  });

  it('keeps the native context menu for inputs in portal dialogs bubbling through the scroll container', () => {
    render(
      <SidebarScrollSurface>
        {createPortal(<input data-testid="portal-input" />, document.body)}
      </SidebarScrollSurface>,
    );
    expect(fireEvent.contextMenu(screen.getByTestId('portal-input'))).toBe(true);
    expect(screen.queryByTestId('organize-menu')).toBeNull();
  });

  it('opens the organize menu at the pointer for blank sidebar area', () => {
    render(
      <SidebarScrollSurface>
        <SidebarInlineSearch search={makeSearch()} allKnownProjects={[]} openSignal={0} />
        <div data-testid="sidebar-blank" />
      </SidebarScrollSurface>,
    );
    expect(fireEvent.contextMenu(screen.getByTestId('sidebar-blank'), { clientX: 32, clientY: 240 })).toBe(false);
    expect(screen.getByTestId('organize-menu')).toBeTruthy();
  });
});
