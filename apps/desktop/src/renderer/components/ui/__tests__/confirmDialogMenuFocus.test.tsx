// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from '../confirm-dialog';
import { ConfirmDialogProvider, useConfirmDialog } from '../confirm-dialog-provider';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '../dropdown-menu';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({
  flashScrollbar: () => {},
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function flushFocusScope(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('DropdownMenu and ConfirmDialog focus handoff', () => {
  it.each(['click', 'Enter'])('keeps focus in new content after menu exit via %s', async (action) => {
    vi.stubGlobal('CSS', { escape: (value: string) => value });
    const getStyle = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((element) => {
      const style = getStyle(element);
      if (element.getAttribute('role') === 'menu') {
        Object.defineProperty(style, 'animationName', {
          configurable: true,
          get: () => element.getAttribute('data-state') === 'closed' ? 'float-out' : 'float-in',
        });
      }
      return style;
    });

    function Harness() {
      const [opened, setOpened] = useState(false);
      return (
        <>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger>Add tab</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem onSelect={() => setOpened(true)}>Terminal</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {opened && <input autoFocus />}
        </>
      );
    }

    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole('button', { name: 'Add tab' }));
    const menu = await screen.findByRole('menu');
    fireEvent(menu, Object.assign(new Event('animationstart'), { animationName: 'float-in' }));
    if (action === 'click') await user.click(screen.getByRole('menuitem'));
    else await user.keyboard('{ArrowDown}{Enter}');

    const input = await screen.findByRole('textbox');
    expect(menu.isConnected).toBe(true);
    expect(menu.getAttribute('data-state')).toBe('closed');
    expect(document.activeElement).toBe(input);
    fireEvent(menu, Object.assign(new Event('animationend'), { animationName: 'float-out' }));
    await waitFor(() => expect(menu.isConnected).toBe(false));
    await flushFocusScope();
    expect(document.activeElement).toBe(input);
  });

  it('does not return ConfirmDialog focus to an unrelated modal={false} menu dismissed by clicking outside', async () => {
    const user = userEvent.setup();
    let dialogFocusEvents = 0;
    const onFocusCapture = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest('[role="alertdialog"]')) {
        dialogFocusEvents += 1;
      }
    };
    document.addEventListener('focus', onFocusCapture, true);
    try {
      function Harness() {
        const [confirmOpen, setConfirmOpen] = useState(false);
        return (
          <div>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger>Machines</DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem>Local</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <button type="button" onClick={() => setConfirmOpen(true)}>
              Delete item
            </button>
            <ConfirmDialog
              open={confirmOpen}
              onOpenChange={setConfirmOpen}
              title="Delete?"
              confirmText="Delete"
              cancelText="Cancel"
            />
          </div>
        );
      }

      render(<Harness />);
      const menuTrigger = screen.getByRole('button', { name: 'Machines' });
      const deleteBtn = screen.getByRole('button', { name: 'Delete item' });

      await user.click(menuTrigger);
      await screen.findByRole('menu');

      await user.click(deleteBtn);
      const dialog = await screen.findByRole('alertdialog');
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      await flushFocusScope();
      expect(dialogFocusEvents).toBe(1);

      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await flushFocusScope();
      expect(document.activeElement).not.toBe(menuTrigger);
    } finally {
      document.removeEventListener('focus', onFocusCapture, true);
    }
  });

  it('does not bind an open modal={false} menu trigger when an external ConfirmDialog opens and takes focus', async () => {
    const user = userEvent.setup();
    let openExternal!: () => void;
    function Harness() {
      const [confirmOpen, setConfirmOpen] = useState(false);
      openExternal = () => setConfirmOpen(true);
      return (
        <div>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger>Add tab</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Files</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          <ConfirmDialog
            open={confirmOpen}
            onOpenChange={setConfirmOpen}
            title="External confirmation"
            confirmText="OK"
            cancelText="Cancel"
          />
        </div>
      );
    }

    render(<Harness />);
    const menuTrigger = screen.getByRole('button', { name: 'Add tab' });
    await user.click(menuTrigger);
    await screen.findByRole('menu');

    act(() => openExternal());
    const dialog = await screen.findByRole('alertdialog');
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    await flushFocusScope();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await flushFocusScope();
    expect(document.activeElement).not.toBe(menuTrigger);
  });

  it('falls back to the deferred menu trigger when restoreFocusTarget points to a detached menu item', async () => {
    const user = userEvent.setup();
    let dialogFocusEvents = 0;
    const onFocusCapture = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest('[role="alertdialog"]')) {
        dialogFocusEvents += 1;
      }
    };
    document.addEventListener('focus', onFocusCapture, true);
    try {
      function Inner() {
        const { confirm } = useConfirmDialog();
        return (
          <DropdownMenu>
            <DropdownMenuTrigger>Actions</DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem
                onSelect={() => {
                  void confirm({
                    title: 'Confirm action',
                    confirmText: 'Proceed',
                    cancelText: 'Cancel',
                    blocking: true,
                  });
                }}
              >
                Run action
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        );
      }

      render(
        <ConfirmDialogProvider>
          <Inner />
        </ConfirmDialogProvider>,
      );
      const trigger = screen.getByRole('button', { name: 'Actions' });
      act(() => trigger.focus());
      await user.keyboard('{Enter}');
      const item = await screen.findByRole('menuitem', { name: 'Run action' });
      await user.click(item);

      const dialog = await screen.findByRole('alertdialog');
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      await flushFocusScope();
      expect(dialogFocusEvents).toBe(1);

      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await flushFocusScope();
      expect(document.activeElement).toBe(trigger);
    } finally {
      document.removeEventListener('focus', onFocusCapture, true);
    }
  });

  it('still defers focus to trigger when a modal={false} menu item opens ConfirmDialog', async () => {
    const user = userEvent.setup();
    let dialogFocusEvents = 0;
    const onFocusCapture = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest('[role="alertdialog"]')) {
        dialogFocusEvents += 1;
      }
    };
    document.addEventListener('focus', onFocusCapture, true);
    try {
      function Harness() {
        const [confirmOpen, setConfirmOpen] = useState(false);
        return (
          <div>
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger>Options</DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={() => setConfirmOpen(true)}>Reset</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            <ConfirmDialog
              open={confirmOpen}
              onOpenChange={setConfirmOpen}
              title="Reset?"
              confirmText="Reset"
              cancelText="Cancel"
            />
          </div>
        );
      }

      render(<Harness />);
      const trigger = screen.getByRole('button', { name: 'Options' });
      await user.click(trigger);
      await user.click(await screen.findByRole('menuitem', { name: 'Reset' }));

      const dialog = await screen.findByRole('alertdialog');
      await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
      await flushFocusScope();
      expect(dialogFocusEvents).toBe(1);

      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await flushFocusScope();
      expect(document.activeElement).toBe(trigger);
    } finally {
      document.removeEventListener('focus', onFocusCapture, true);
    }
  });
});
