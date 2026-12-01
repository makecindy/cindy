// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { BrowserBackendSubsection } from '../BrowserBackendSubsection';
import { additionalSettings } from '../AdditionalSettings.settings-search';

afterEach(cleanup);

describe('BrowserBackendSubsection', () => {
  it('points cleanup search to the browser selector when the cleanup switch is unavailable', () => {
    render(
      <BrowserBackendSubsection
        active="external"
        pending={false}
        recovering={false}
        health={{ active: 'external', status: 'ready', canRecover: false }}
        onSelect={vi.fn()}
        onRecover={vi.fn()}
        onToggleAutoCloseTaskTabs={vi.fn()}
      />,
    );

    const { targetId, fallbackTargetId } = additionalSettings.browserAutoCloseTaskTabs;
    expect(document.getElementById(targetId)).toBeNull();
    expect(document.getElementById(fallbackTargetId ?? '')?.textContent ?? '')
      .toContain('settings.computerUse.browserBackend.userBrowser.title');
  });

  it('shows a one-click recovery action with an explicit error state', () => {
    const onRecover = vi.fn();
    render(
      <BrowserBackendSubsection
        active="rsb-webview"
        pending={false}
        recovering={false}
        health={{
          active: 'rsb-webview',
          status: 'error',
          canRecover: true,
          reason: 'disposing',
        }}
        onSelect={vi.fn()}
        onRecover={onRecover}
      />,
    );

    expect(screen.getByRole('alert').textContent).toContain(
      'settings.computerUse.browserBackend.health.error',
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.computerUse.browserBackend.health.recover',
      }),
    );
    expect(onRecover).toHaveBeenCalledOnce();
  });

  it('keeps reconnect available after the replacement is healthy', () => {
    render(
      <BrowserBackendSubsection
        active="rsb-webview"
        pending={false}
        recovering={false}
        health={{ active: 'rsb-webview', status: 'ready', canRecover: true }}
        onSelect={vi.fn()}
        onRecover={vi.fn()}
      />,
    );

    expect(screen.getByRole('status').textContent).toContain(
      'settings.computerUse.browserBackend.health.ready',
    );
    expect(
      screen.getByRole('button', {
        name: 'settings.computerUse.browserBackend.health.reconnect',
      }),
    ).toBeTruthy();
  });

  it('keeps its accessible name while loading, prevents repeats and uses reduced-motion-aware feedback', () => {
    const onRecover = vi.fn();
    render(
      <BrowserBackendSubsection
        active="rsb-webview"
        pending={false}
        recovering
        health={{ active: 'rsb-webview', status: 'ready', canRecover: true }}
        onSelect={vi.fn()}
        onRecover={onRecover}
      />,
    );

    const button = screen.getByRole('button', {
      name: 'settings.computerUse.browserBackend.health.reconnect',
    });
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect((button as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button);
    expect(onRecover).not.toHaveBeenCalled();
    expect(button.querySelector('.opacity-0')?.textContent).toContain(
      'settings.computerUse.browserBackend.health.reconnect',
    );
    const spinner = button.querySelector('.animate-spinner');
    expect(spinner?.classList.contains('animate-spinner')).toBe(true);
    expect(spinner?.classList.contains('motion-reduce:animate-none')).toBe(true);
    expect(spinner?.classList.contains('animate-spin')).toBe(false);
  });

  it('offers task-tab cleanup only for My browser and toggles it', () => {
    const onToggle = vi.fn();
    const { rerender } = render(
      <BrowserBackendSubsection
        active="user-browser"
        pending={false}
        recovering={false}
        health={{ active: 'user-browser', status: 'ready', canRecover: false }}
        onSelect={vi.fn()}
        onRecover={vi.fn()}
        autoCloseTaskTabs={false}
        onToggleAutoCloseTaskTabs={onToggle}
      />,
    );
    const toggle = screen.getByRole('switch', {
      name: 'settings.computerUse.browserBackend.autoCloseTaskTabs.title',
    });
    fireEvent.click(toggle);
    expect(onToggle).toHaveBeenCalledWith(true);
    rerender(
      <BrowserBackendSubsection
        active="external"
        pending={false}
        recovering={false}
        health={{ active: 'external', status: 'ready', canRecover: false }}
        onSelect={vi.fn()}
        onRecover={vi.fn()}
      />,
    );
    expect(screen.queryByRole('switch', {
      name: 'settings.computerUse.browserBackend.autoCloseTaskTabs.title',
    })).toBeNull();
    rerender(
      <BrowserBackendSubsection
        active="user-browser"
        pending={false}
        recovering={false}
        health={{ active: 'user-browser', status: 'ready', canRecover: false }}
        onSelect={vi.fn()}
        onRecover={vi.fn()}
        autoCloseTaskTabs={false}
      />,
    );
    expect(screen.queryByRole('switch', {
      name: 'settings.computerUse.browserBackend.autoCloseTaskTabs.title',
    })).toBeNull();
  });

  it('does not show embedded recovery controls for the external backend', () => {
    render(
      <BrowserBackendSubsection
        active="external"
        pending={false}
        recovering={false}
        health={{ active: 'external', status: 'ready', canRecover: false }}
        onSelect={vi.fn()}
        onRecover={vi.fn()}
      />,
    );

    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

// Regression 2026-11-07: a usable plugin with a stale selection was mislabeled as outdated.
// Render the real setup row; cover updating vs selection with no update/store action (unit/jsdom).
it.each(['plugin-updating', 'plugin-selection-required'] as const)('explains %s without claiming the plugin is outdated', reason => {
  const setup = vi.fn();
  render(<BrowserBackendSubsection active="user-browser" pending={false} recovering={false}
    health={{ active: 'user-browser', status: 'error', canRecover: false, reason }}
    onSelect={vi.fn()} onRecover={vi.fn()} userBrowserPluginState="enabled"
    userBrowserPluginSupportsControl onSetUpUserBrowser={setup} />);
  const prefix = 'settings.computerUse.browserBackend.userBrowserSetup.';
  expect(screen.queryByText(prefix + 'updatePluginTitle')).toBeNull();
  if (reason === 'plugin-updating') {
    expect(screen.getByText(prefix + 'updatingTitle')).toBeTruthy();
    expect(screen.queryByRole('button', { name: prefix + 'selectPlugin' })).toBeNull();
  } else {
    fireEvent.click(screen.getByRole('button', { name: prefix + 'selectPlugin' }));
    expect(setup).toHaveBeenCalledOnce();
  }
});
