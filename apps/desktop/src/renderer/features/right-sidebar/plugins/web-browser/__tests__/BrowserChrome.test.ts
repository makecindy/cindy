// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createElement, createRef } from 'react';

import tailwindConfig from '../../../../../../../tailwind.config';
import { BrowserChrome, type BrowserChromeHandle, type BrowserChromeProps } from '../BrowserChrome';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/components/ui/dropdown-menu', () => {
  const react = require('react') as typeof import('react');
  return {
    DropdownMenu: ({ children }: { children: React.ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    DropdownMenuContent: ({ children }: { children: React.ReactNode }) =>
      react.createElement('div', null, children),
    DropdownMenuItem: ({
      children,
      onSelect,
      disabled,
    }: {
      children: React.ReactNode;
      onSelect?: () => void;
      disabled?: boolean;
    }) =>
      react.createElement(
        'button',
        { type: 'button', disabled, onClick: () => onSelect?.() },
        children,
      ),
  };
});

function renderChrome(
  url = 'https://www.taptap.cn/',
  extra: {
    commentSupported?: boolean;
    canOpenInSystemBrowser?: boolean;
    isLoading?: boolean;
    canGoBack?: boolean;
    canGoForward?: boolean;
    commentActive?: boolean;
    onReload?: () => void;
    onStop?: () => void;
  } = {},
) {
  const onNavigate = vi.fn();
  const onOpenInSystemBrowser = vi.fn();
  const onCopyLink = vi.fn();
  const ref = createRef<BrowserChromeHandle>();
  const props: BrowserChromeProps = {
    visible: true,
    url,
    isLoading: extra.isLoading ?? false,
    canGoBack: extra.canGoBack ?? false,
    canGoForward: extra.canGoForward ?? false,
    onNavigate,
    onReload: extra.onReload ?? vi.fn(),
    onStop: extra.onStop ?? vi.fn(),
    onGoBack: vi.fn(),
    onGoForward: vi.fn(),
    onCaptureScreenshot: vi.fn(),
    commentActive: extra.commentActive ?? false,
    onToggleComment: vi.fn(),
    onOpenInSystemBrowser,
    onCopyLink,
    commentSupported: extra.commentSupported,
    canOpenInSystemBrowser: extra.canOpenInSystemBrowser ?? true,
  };
  const chromeWithPage = (nextUrl: string) => createElement('div', null,
    createElement(BrowserChrome, { ...props, url: nextUrl, ref }),
    createElement('button', { type: 'button' }, 'Page content'),
    createElement('button', { type: 'button', 'data-cancel-address-edit': '' }, 'Cancel address edit'),
  );
  const view = render(chromeWithPage(url));
  return {
    onNavigate, onOpenInSystemBrowser, onCopyLink, ref,
    setPageUrl: (nextUrl: string) => view.rerender(chromeWithPage(nextUrl)),
  };
}

describe('BrowserChrome', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it.each(['Tab', 'pointer'] as const)('leaves an unchanged address without navigating by %s', async (method) => {
    const user = userEvent.setup();
    const { onNavigate } = renderChrome();
    await user.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    await waitFor(() => expect(document.activeElement).toBe(input));
    if (method === 'Tab') await user.tab();
    else await user.click(screen.getByRole('button', { name: 'Page content' }));

    expect(screen.queryByRole('textbox')).toBeNull();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('does not navigate after changing the address back to the initial text', () => {
    const { onNavigate } = renderChrome();
    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'other.test' } });
    fireEvent.change(input, { target: { value: 'https://www.taptap.cn/' } });
    fireEvent.blur(input);

    expect(screen.queryByRole('textbox')).toBeNull();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('does not navigate back to the old page if the page redirects during untouched address editing', () => {
    const { onNavigate, setPageUrl } = renderChrome();
    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox') as HTMLInputElement;
    setPageUrl('https://redirected.test/');
    expect(input.value).toBe('https://www.taptap.cn/');
    fireEvent.blur(input);

    expect(screen.getByRole('button', { name: 'https://redirected.test/' })).toBeTruthy();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('leaves a new tab on its start page when the address is unchanged', () => {
    const { onNavigate } = renderChrome('about:blank');
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.newTab' }));
    const input = screen.getByRole('textbox') as HTMLInputElement;
    expect(input.value).toBe('about:blank');
    fireEvent.blur(input);

    expect(screen.getByRole('button', { name: 'rightSidebar.browser.newTab' })).toBeTruthy();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('does not navigate on blur when editing starts through the address-bar shortcut', async () => {
    const { onNavigate, ref } = renderChrome();
    act(() => ref.current?.focusUrlBar());
    const input = screen.getByRole('textbox') as HTMLInputElement;
    await waitFor(() => expect(document.activeElement).toBe(input));
    expect(input.selectionEnd).toBe(input.value.length);
    fireEvent.blur(input);

    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('still reloads the same address when Enter is pressed', () => {
    const { onNavigate } = renderChrome();
    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    fireEvent.keyDown(screen.getByRole('textbox'), { key: 'Enter' });

    expect(onNavigate).toHaveBeenCalledExactlyOnceWith('https://www.taptap.cn/');
  });

  it.each(['Escape', 'cancel target'] as const)('does not navigate to a changed address after %s', (method) => {
    const { onNavigate } = renderChrome();
    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'other.test' } });
    if (method === 'Escape') fireEvent.keyDown(input, { key: 'Escape' });
    else fireEvent.blur(input, { relatedTarget: screen.getByRole('button', { name: 'Cancel address edit' }) });

    expect(screen.queryByRole('textbox')).toBeNull();
    expect(onNavigate).not.toHaveBeenCalled();
  });

  it('submits Ctrl+Enter once and suppresses the following blur submit', () => {
    const { onNavigate } = renderChrome();

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'google' } });
    fireEvent.keyDown(input, { key: 'Enter', ctrlKey: true });
    fireEvent.blur(input);

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('https://www.google.com');
  });

  it.each([
    ['C:/Users/alice/.codex/v1/x.html', 'file:///C:/Users/alice/.codex/v1/x.html'],
    ['c:\\Users\\alice\\my page #1.html', 'file:///C:/Users/alice/my%20page%20%231.html'],
    ['\\\\host\\share\\a.html', 'file://host/share/a.html'],
    ['/Users/x/my file #1.html', 'file:///Users/x/my%20file%20%231.html'],
    ['localhost:3000', 'https://localhost:3000'],
    ['example.com', 'https://example.com'],
    ['192.168.1.1:8080/a.b', 'https://192.168.1.1:8080/a.b'],
    ['react hooks tutorial', 'https://www.google.com/search?q=react%20hooks%20tutorial'],
  ])('navigates omnibox input %s to %s on Enter', (typed, expectedUrl) => {
    const { onNavigate } = renderChrome();

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: typed } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith(expectedUrl);
  });

  it('converts a pasted Windows local path to a file: URL on blur submit', () => {
    const { onNavigate } = renderChrome();

    fireEvent.click(screen.getByRole('button', { name: 'https://www.taptap.cn/' }));
    const input = screen.getByRole('textbox');
    fireEvent.change(input, { target: { value: 'C:/Users/alice/.codex/v1/x.html' } });
    fireEvent.blur(input);

    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledWith('file:///C:/Users/alice/.codex/v1/x.html');
  });

  it('renders the page-comment button by default (commentSupported defaults to true)', () => {
    renderChrome();
    expect(screen.getByRole('button', { name: 'rightSidebar.browser.comment' })).toBeTruthy();
  });

  it('describes exiting comment mode while the page-comment tool is active', () => {
    renderChrome('https://www.taptap.cn/', { commentActive: true });

    expect(
      screen.getByRole('button', { name: 'rightSidebar.browser.exitCommentMode' }),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'rightSidebar.browser.comment' })).toBeNull();
  });

  it('hides the page-comment button when commentSupported is false (detached sidebar window has no composer)', () => {
    renderChrome('https://www.taptap.cn/', { commentSupported: false });
    expect(screen.queryByRole('button', { name: 'rightSidebar.browser.comment' })).toBeNull();
  });

  it('shows a compositor-friendly refresh animation while loading and stops on click', () => {
    const onReload = vi.fn();
    const onStop = vi.fn();
    renderChrome('https://www.taptap.cn/', {
      isLoading: true,
      onReload,
      onStop,
    });

    const button = screen.getByRole('button', { name: 'rightSidebar.browser.stop' });
    const spinner = button.querySelector('span');
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(spinner?.classList.contains('animate-spinner')).toBe(true);
    expect(spinner?.classList.contains('animate-spin')).toBe(false);
    expect(spinner?.classList.contains('motion-reduce:hidden')).toBe(true);
    expect(button.querySelector('.lucide-rotate-cw')).toBeTruthy();
    expect(
      button
        .querySelector('.lucide-x')
        ?.parentElement?.classList.contains('motion-reduce:inline-flex'),
    ).toBe(true);

    fireEvent.click(button);
    expect(onStop).toHaveBeenCalledOnce();
    expect(onReload).not.toHaveBeenCalled();
  });

  it('keeps the idle refresh icon static and reloads on click', () => {
    const onReload = vi.fn();
    const onStop = vi.fn();
    renderChrome('https://www.taptap.cn/', { onReload, onStop });

    const button = screen.getByRole('button', { name: 'rightSidebar.browser.reload' });
    expect(button.hasAttribute('aria-busy')).toBe(false);
    expect(button.querySelector('span')?.classList.contains('animate-spinner')).toBe(false);

    fireEvent.click(button);
    expect(onReload).toHaveBeenCalledOnce();
    expect(onStop).not.toHaveBeenCalled();
  });

  it('explains why back and forward navigation are unavailable', () => {
    renderChrome();

    expect(
      screen
        .getByRole('button', { name: 'rightSidebar.browser.goBackUnavailable' })
        .getAttribute('aria-disabled'),
    ).toBe('true');
    expect(
      screen
        .getByRole('button', { name: 'rightSidebar.browser.goForwardUnavailable' })
        .getAttribute('aria-disabled'),
    ).toBe('true');
  });

  it('uses action labels when back and forward navigation are available', () => {
    renderChrome('https://www.taptap.cn/', { canGoBack: true, canGoForward: true });

    expect(screen.getByRole('button', { name: 'rightSidebar.browser.goBack' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'rightSidebar.browser.goForward' })).toBeTruthy();
  });

  it('routes the refresh spinner through the approved semantic cycle token', () => {
    const animation = (
      tailwindConfig.theme?.extend?.animation as Record<string, string> | undefined
    )?.spinner;

    expect(animation).toContain('var(--motion-spinner-cycle, 1000ms)');
    expect(animation).not.toContain('--motion-enter');
    expect(animation).not.toContain('spin 1s');
  });

  it('fires open-in-system-browser and copy-link from the more menu when the link is valid', () => {
    const { onOpenInSystemBrowser, onCopyLink } = renderChrome();

    fireEvent.click(
      screen.getByRole('button', { name: 'rightSidebar.browser.openInSystemBrowser' }),
    );
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.copyLink' }));

    expect(onOpenInSystemBrowser).toHaveBeenCalledTimes(1);
    expect(onCopyLink).toHaveBeenCalledTimes(1);
  });

  it('disables both more-menu items when there is no valid link (about:blank new tab)', () => {
    const { onOpenInSystemBrowser, onCopyLink } = renderChrome('about:blank');

    const openItem = screen.getByRole('button', {
      name: 'rightSidebar.browser.openInSystemBrowser',
    }) as HTMLButtonElement;
    const copyItem = screen.getByRole('button', {
      name: 'rightSidebar.browser.copyLink',
    }) as HTMLButtonElement;

    expect(openItem.disabled).toBe(true);
    expect(copyItem.disabled).toBe(true);

    fireEvent.click(openItem);
    fireEvent.click(copyItem);
    expect(onOpenInSystemBrowser).not.toHaveBeenCalled();
    expect(onCopyLink).not.toHaveBeenCalled();
  });

  it('disables system-browser opening when the host has no safe opener for the URL', () => {
    const { onOpenInSystemBrowser, onCopyLink } = renderChrome('file:///tmp/notes.md', {
      canOpenInSystemBrowser: false,
    });

    const openItem = screen.getByRole('button', {
      name: 'rightSidebar.browser.openInSystemBrowser',
    }) as HTMLButtonElement;
    const copyItem = screen.getByRole('button', {
      name: 'rightSidebar.browser.copyLink',
    }) as HTMLButtonElement;

    expect(openItem.disabled).toBe(true);
    expect(copyItem.disabled).toBe(false);
  });
});
