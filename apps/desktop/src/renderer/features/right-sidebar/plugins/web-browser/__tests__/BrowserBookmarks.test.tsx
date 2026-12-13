// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { BookmarkStartPage } from '../BrowserBookmarks';
import { BrowserChrome } from '../BrowserChrome';
import { bookmarkUrl, useBrowserBookmarks } from '../useBrowserBookmarks';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

beforeEach(() => {
  const queues = new Map<string, Promise<unknown>>();
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: <T,>(key: string, run: () => T | Promise<T>) => {
        const result = (queues.get(key) ?? Promise.resolve()).then(run);
        queues.set(key, result.catch(() => undefined));
        return result;
      },
    },
  });
});

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(navigator, 'locks');
  localStorage.clear();
  setDataOwnerGeneration(null);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const noop = () => undefined;
const props = {
  url: 'https://example.org',
  title: 'Example',
  isLoading: false,
  canGoBack: false,
  canGoForward: false,
  canOpenInSystemBrowser: true,
  commentActive: false,
  onNavigate: noop,
  onReload: noop,
  onStop: noop,
  onGoBack: noop,
  onGoForward: noop,
  onCaptureScreenshot: noop,
  onToggleComment: noop,
  onOpenInSystemBrowser: noop,
  onCopyLink: noop,
};

function button(action: string) {
  return screen.getByRole('button', { name: 'rightSidebar.browser.bookmarks.' + action });
}

it('shares a saved URL across tabs and remounts, edits it from the star and removes it from a new tab', async () => {
  const user = userEvent.setup();
  const navigate = vi.fn();
  render(<BookmarkStartPage onNavigate={navigate} />);
  const tab = render(<BrowserChrome {...props} />);
  await user.click(button('add'));
  expect(button('edit').getAttribute('aria-pressed')).toBe('true');
  await user.click(screen.getByText('Example'));
  expect(navigate).toHaveBeenCalledWith('https://example.org/');
  tab.unmount();
  render(<BrowserChrome {...props} />);
  await user.click(button('edit'));
  const input = await screen.findByRole('textbox');
  await user.clear(input);
  await user.type(input, 'New title{Enter}');
  const tile = await screen.findByText('New title');
  await waitFor(() => expect(screen.queryByRole('textbox')).toBeNull());
  fireEvent.contextMenu(tile);
  await user.click(button('remove'));
  expect(await screen.findByText('rightSidebar.browser.bookmarks.empty')).toBeTruthy();
  expect(button('add')).toBeTruthy();
});

it.each(['{Enter}', ' '])('preserves keyboard focus after saving with %s', async (key) => {
  const user = userEvent.setup();
  render(<BrowserChrome {...props} />);
  const star = button('add');
  act(() => star.focus());

  await user.keyboard(key);

  const savedStar = await screen.findByRole('button', { name: 'rightSidebar.browser.bookmarks.edit' });
  expect(savedStar).toBe(star);
  expect(document.activeElement).toBe(savedStar);
  await user.keyboard('{Enter}');
  const editor = await screen.findByRole('dialog');
  expect(editor.contains(document.activeElement)).toBe(true);

  await user.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement).toBe(savedStar));

  await user.keyboard('{Enter}');
  await user.tab();
  expect(document.activeElement).toBe(button('remove'));
  await user.keyboard('{Enter}');
  await waitFor(() => {
    expect(button('add')).toBe(star);
    expect(document.activeElement).toBe(star);
  });
});

it.each([
  { shortcut: '{Shift>}{F10}{/Shift}', close: 'escape' },
  { shortcut: '{ContextMenu}', close: 'save' },
  { shortcut: '{ContextMenu}', close: 'outside' },
] as const)('handles tile focus when closing by $close', async ({ shortcut, close }) => {
  const user = userEvent.setup();
  const navigate = vi.fn();
  render(<BrowserChrome {...props} />);
  await user.click(button('add'));
  render(<><BookmarkStartPage onNavigate={navigate} /><button type="button">Outside</button></>);
  const tile = screen.getByRole('button', { name: 'Example' });
  act(() => tile.focus());

  await user.keyboard(shortcut);
  const input = await screen.findByRole('textbox');
  expect(document.activeElement).toBe(input);

  if (close === 'save') {
    await user.clear(input);
    await user.type(input, 'Renamed{Enter}');
  } else if (close === 'escape') {
    await user.keyboard('{Escape}');
  } else {
    await user.click(screen.getByRole('button', { name: 'Outside' }));
  }

  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('button', { name: close === 'save' ? 'Renamed' : 'Example' })).toBe(tile);
  expect(document.activeElement).toBe(close === 'outside'
    ? screen.getByRole('button', { name: 'Outside' })
    : tile);
  expect(navigate).not.toHaveBeenCalled();
});

it.each(['removed', 'next tile', 'failed', 'outside', 'hidden'] as const)(
  'only restores focus for a successful removal in the active start page (%s)',
  async (outcome) => {
    const user = userEvent.setup();
    render(<BrowserChrome {...props} />);
    await user.click(button('add'));

    const address = screen.getByRole('button', { name: props.url });
    if (outcome === 'next tile') {
      const other = render(<BrowserChrome {...props} url="https://example.net" title="Other" />);
      await user.click(button('add'));
      other.unmount();
    }
    const focusAddress = vi.fn(() => address.focus());
    const startPage = render(<BookmarkStartPage onNavigate={noop} onFocusAfterRemoval={focusAddress} />);
    const outside = render(<button type="button">Outside</button>);
    const tile = screen.getByRole('button', { name: 'Example' });
    act(() => tile.focus());
    await user.keyboard('{ContextMenu}');
    const remove = button('remove');
    await user.tab();
    expect(document.activeElement).toBe(remove);

    if (outcome === 'failed') {
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error(); });
    }
    let release!: () => void;
    const held = navigator.locks.request('xdt:browserBookmarks:v1:none', () =>
      new Promise<void>((resolve) => { release = resolve; }));
    await user.keyboard('{Enter}');
    const outsideButton = outside.getByRole('button', { name: 'Outside' });
    if (outcome === 'outside' || outcome === 'hidden') {
      await user.click(outsideButton);
      if (outcome === 'hidden') startPage.unmount();
    }
    await act(async () => {
      release();
      await held;
    });

    if (outcome === 'failed') {
      await waitFor(() => expect(toast.error).toHaveBeenCalled());
      expect(screen.getByRole('dialog')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'Example' })).toBe(tile);
      expect(focusAddress).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.queryByRole('button', { name: 'Example' })).toBeNull();
      if (outcome === 'removed' || outcome === 'next tile') {
        if (outcome === 'next tile') expect(screen.getByRole('button', { name: 'Other' })).toBeTruthy();
        await waitFor(() => expect(document.activeElement).toBe(address));
        expect(focusAddress).toHaveBeenCalledOnce();
      } else {
        expect(document.activeElement).toBe(outsideButton);
        expect(focusAddress).not.toHaveBeenCalled();
      }
    }
  },
);

it('opens a saved site through More and isolates it across accounts', async () => {
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const navigate = vi.fn();
  render(<BrowserChrome {...props} onNavigate={navigate} />);
  fireEvent.click(button('add'));
  await screen.findByRole('button', { name: 'rightSidebar.browser.bookmarks.edit' });
  act(() => setDataOwnerGeneration('other'));
  expect(button('add')).toBeTruthy();
  act(() => setDataOwnerGeneration(null));
  fireEvent.keyDown(screen.getByRole('button', { name: 'rightSidebar.browser.moreTools' }), {
    key: 'Enter',
  });
  await userEvent.click(
    await screen.findByRole('menuitem', { name: 'rightSidebar.browser.bookmarks.title' }),
  );
  fireEvent.click(await screen.findByText('Example'));
  expect(navigate).toHaveBeenCalledWith('https://example.org/');
});

it('opens a saved bookmark from More without submitting the address draft', async () => {
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const user = userEvent.setup();
  const navigate = vi.fn();
  render(<BrowserChrome {...props} onNavigate={navigate} />);
  await user.click(button('add'));
  await user.click(screen.getByRole('button', { name: props.url }));
  const address = screen.getByRole('textbox');
  await waitFor(() => expect(document.activeElement).toBe(address));
  await user.clear(address);
  await user.type(address, 'draft.example');

  await user.click(screen.getByRole('button', { name: 'rightSidebar.browser.moreTools' }));
  await user.click(await screen.findByRole('menuitem', { name: 'rightSidebar.browser.bookmarks.title' }));
  fireEvent.click(screen.getByRole('menuitem', { name: 'Example' }));
  expect(navigate.mock.calls).toEqual([['https://example.org/']]);
});

it('keeps the star empty on failed storage writes', async () => {
  render(<BrowserChrome {...props} />);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error();
  });
  fireEvent.click(button('add'));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith('rightSidebar.browser.bookmarks.failed'));
  expect(button('add').getAttribute('aria-pressed')).toBe('false');
});

it('serializes concurrent bookmarks edits and discards queued writes after an account change', async () => {
  const firstWindow = renderHook(useBrowserBookmarks);
  const secondWindow = renderHook(useBrowserBookmarks);
  const first = { url: 'https://example.org/', title: 'First', favicon: null };
  const second = { url: 'https://example.net/', title: 'Second', favicon: null };

  await act(async () => {
    const lockName = 'xdt:browserBookmarks:v1:none';
    let unlock!: () => void;
    const release = new Promise<void>((resolve) => { unlock = resolve; });
    const held = navigator.locks.request(lockName, () => release);
    await Promise.resolve();
    const firstSave = firstWindow.result.current.add(first);
    const secondSave = secondWindow.result.current.add(second);
    await Promise.resolve();
    expect(localStorage.getItem(lockName)).toBeNull();
    unlock();
    await Promise.all([held, firstSave, secondSave]);
  });
  expect(secondWindow.result.current.entries).toEqual([second, first]);

  await act(async () => {
    await Promise.all([
      firstWindow.result.current.edit(first.url, null),
      secondWindow.result.current.edit(second.url, 'Renamed'),
    ]);
  });
  expect(firstWindow.result.current.entries).toEqual([{ ...second, title: 'Renamed' }]);

  await act(async () => {
    const pending = secondWindow.result.current.add(first);
    setDataOwnerGeneration('other');
    setDataOwnerGeneration(null);
    expect(await pending).toBe(false);
  });
  expect(firstWindow.result.current.entries).toEqual([{ ...second, title: 'Renamed' }]);
});

it('preserves query and fragment but excludes credentials, blank tabs and non-web schemes', () => {
  expect(bookmarkUrl('https://example.org/a?q=1#part')).toBe('https://example.org/a?q=1#part');
  for (const url of [
    'https://user:pass@example.org/',
    'about:blank',
    'file:///a',
    'javascript:void(0)',
    '',
  ]) {
    expect(bookmarkUrl(url)).toBeNull();
  }
});
