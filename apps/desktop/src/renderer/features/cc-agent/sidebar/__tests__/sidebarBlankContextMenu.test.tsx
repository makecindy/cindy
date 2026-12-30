// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ChatInviteDialog } from '@/features/bots/ChatInviteDialog';
import { loadSidebarCallback } from '../../__tests__/loadSidebarCallback';
import type { useConversationSearch } from '../ConversationSearchBox';
import { SidebarInlineSearch } from '../SidebarInlineSearch';
import {
  isEditableContextMenuTarget,
  shouldIgnoreSidebarBlankContextMenu,
} from '../sidebarBlankContextMenu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks/useAppShortcut', () => ({
  useAppShortcutDisplay: () => null,
}));

vi.mock('../ConversationSearchBox', () => ({
  PinnedSearchChip: () => null,
  SearchFilterMenu: () => null,
}));

vi.mock('@/features/bots/botGroupStore', () => ({
  refreshBotGroups: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn() },
}));

function makeSearchState(query = '宿主输入框示例文本 ABCD'): ReturnType<typeof useConversationSearch> {
  return {
    query,
    trimmed: query.trim(),
    setQuery: vi.fn(),
    resume: vi.fn(),
    pinnedOnly: false,
    lockedProjectKey: null,
    lockedProjectName: null,
    lockedSessionGroupName: null,
    clearLock: vi.fn(),
    matchAll: false,
    setMatchAll: vi.fn(),
    statusFilter: 'all',
    setStatusFilter: vi.fn(),
    agentFilter: 'all',
    setAgentFilter: vi.fn(),
    lastActivityFilter: 'all',
    setLastActivityFilter: vi.fn(),
    projectSelection: 'all',
    setProjectSelection: vi.fn(),
    sortBy: 'relevance',
    setSortBy: vi.fn(),
    activeFilterCount: 0,
    resetFilters: vi.fn(),
    results: [],
    status: 'idle',
    poolCapped: false,
    handleSelect: vi.fn(),
  } as unknown as ReturnType<typeof useConversationSearch>;
}

function createRealSidebarBlankHandler(setOrganizeMenuPos: ReturnType<typeof vi.fn>) {
  return loadSidebarCallback('handleSidebarBlankContextMenu', {
    setOrganizeMenuPos,
    shouldIgnoreSidebarBlankContextMenu,
  }) as (event: React.MouseEvent<HTMLElement>) => void;
}

function dispatchContextMenu(target: Node, coords = { clientX: 64, clientY: 92 }): MouseEvent {
  const event = new MouseEvent('contextmenu', {
    bubbles: true,
    cancelable: true,
    clientX: coords.clientX,
    clientY: coords.clientY,
  });
  target.dispatchEvent(event);
  return event;
}

describe('handleSidebarBlankContextMenu', () => {
  beforeEach(() => {
    setDataOwnerGeneration('account', 1);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        maker: {
          chatServer: {
            status: vi.fn().mockResolvedValue({ personalMask: false }),
          },
        },
      },
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('preserves default contextmenu on SidebarInlineSearch input and still opens organize menu on sidebar blank area', () => {
    const setOrganizeMenuPos = vi.fn();
    const handleSidebarBlankContextMenu = createRealSidebarBlankHandler(setOrganizeMenuPos);

    render(
      <div
        data-testid="sidebar-scroll"
        onContextMenu={handleSidebarBlankContextMenu}
      >
        <SidebarInlineSearch
          search={makeSearchState()}
          allKnownProjects={[]}
          openSignal={0}
        />
        <div data-testid="sidebar-blank-area" />
      </div>,
    );

    const searchInput = screen.getByRole('textbox', {
      name: 'ccAgent.search.placeholder',
    }) as HTMLInputElement;
    searchInput.select();

    const inputEvent = dispatchContextMenu(searchInput, { clientX: 48, clientY: 22 });
    expect(inputEvent.defaultPrevented).toBe(false);
    expect(setOrganizeMenuPos).not.toHaveBeenCalled();

    const blankEvent = dispatchContextMenu(screen.getByTestId('sidebar-blank-area'), {
      clientX: 120,
      clientY: 240,
    });
    expect(blankEvent.defaultPrevented).toBe(true);
    expect(setOrganizeMenuPos).toHaveBeenCalledExactlyOnceWith({ x: 120, y: 240 });
  });

  it('preserves default contextmenu when ChatInviteDialog portals out of the sidebar scroll container', () => {
    const setOrganizeMenuPos = vi.fn();
    const handleSidebarBlankContextMenu = createRealSidebarBlankHandler(setOrganizeMenuPos);

    render(
      <div
        data-testid="sidebar-scroll"
        onContextMenu={handleSidebarBlankContextMenu}
      >
        <ChatInviteDialog onClose={vi.fn()} />
      </div>,
    );

    const inviteInput = screen.getByRole('textbox', {
      name: 'bots.groupChat.server.inviteLink',
    });
    const inputEvent = dispatchContextMenu(inviteInput, { clientX: 200, clientY: 160 });
    expect(inputEvent.defaultPrevented).toBe(false);
    expect(setOrganizeMenuPos).not.toHaveBeenCalled();

    const dialogTitle = screen.getByRole('heading');
    const dialogEvent = dispatchContextMenu(dialogTitle, { clientX: 210, clientY: 140 });
    expect(dialogEvent.defaultPrevented).toBe(false);
    expect(setOrganizeMenuPos).not.toHaveBeenCalled();
  });

  it('ignores textarea and editable contenteditable targets while still handling non-editable islands', () => {
    const setOrganizeMenuPos = vi.fn();
    const handleSidebarBlankContextMenu = createRealSidebarBlankHandler(setOrganizeMenuPos);

    render(
      <div
        data-testid="sidebar-scroll"
        onContextMenu={handleSidebarBlankContextMenu}
      >
        <textarea data-testid="sidebar-textarea" defaultValue="notes" />
        <div data-testid="editable-root" contentEditable suppressContentEditableWarning>
          <span data-testid="editable-child">editable text</span>
          <span data-testid="non-editable-island" contentEditable={false}>
            static badge
          </span>
        </div>
        <div
          data-testid="row-with-own-menu"
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
        />
      </div>,
    );

    const textareaEvent = dispatchContextMenu(screen.getByTestId('sidebar-textarea'));
    expect(textareaEvent.defaultPrevented).toBe(false);

    const editableChild = screen.getByTestId('editable-child');
    const editableChildEvent = dispatchContextMenu(editableChild);
    expect(editableChildEvent.defaultPrevented).toBe(false);

    const editableTextNode = editableChild.firstChild;
    expect(editableTextNode).not.toBeNull();
    const textNodeEvent = dispatchContextMenu(editableTextNode!);
    expect(textNodeEvent.defaultPrevented).toBe(false);

    fireEvent.contextMenu(screen.getByTestId('row-with-own-menu'));
    expect(setOrganizeMenuPos).not.toHaveBeenCalled();

    const nonEditableIslandEvent = dispatchContextMenu(screen.getByTestId('non-editable-island'), {
      clientX: 77,
      clientY: 88,
    });
    expect(nonEditableIslandEvent.defaultPrevented).toBe(true);
    expect(setOrganizeMenuPos).toHaveBeenCalledExactlyOnceWith({ x: 77, y: 88 });
  });

  it('recognizes plaintext-only, empty, and inherited contenteditable attributes', () => {
    const host = document.createElement('div');
    host.setAttribute('contenteditable', 'plaintext-only');
    const inheritedChild = document.createElement('span');
    inheritedChild.setAttribute('contenteditable', 'INHERIT');
    host.appendChild(inheritedChild);

    const emptyHost = document.createElement('div');
    emptyHost.setAttribute('contenteditable', '');

    const disabledHost = document.createElement('div');
    disabledHost.setAttribute('contenteditable', 'false');

    expect(isEditableContextMenuTarget(inheritedChild)).toBe(true);
    expect(isEditableContextMenuTarget(emptyHost)).toBe(true);
    expect(isEditableContextMenuTarget(disabledHost)).toBe(false);
    expect(isEditableContextMenuTarget(null)).toBe(false);
  });
});
