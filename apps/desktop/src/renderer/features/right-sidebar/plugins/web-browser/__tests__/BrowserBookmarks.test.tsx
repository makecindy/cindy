// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { BookmarkStartPage } from '../BrowserBookmarks';
import { BrowserChrome } from '../BrowserChrome';
import { bookmarkUrl } from '../useBrowserBookmarks';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));

afterEach(() => {
  cleanup();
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
  expect(screen.getByText('rightSidebar.browser.bookmarks.empty')).toBeTruthy();
  expect(button('add')).toBeTruthy();
});

it('opens a saved site through More and isolates it across accounts', async () => {
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  const navigate = vi.fn();
  render(<BrowserChrome {...props} onNavigate={navigate} />);
  fireEvent.click(button('add'));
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

it('keeps the star empty on failed storage writes', () => {
  render(<BrowserChrome {...props} />);
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
    throw new Error();
  });
  fireEvent.click(button('add'));
  expect(toast.error).toHaveBeenCalledWith('rightSidebar.browser.bookmarks.failed');
  expect(button('add').getAttribute('aria-pressed')).toBe('false');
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
