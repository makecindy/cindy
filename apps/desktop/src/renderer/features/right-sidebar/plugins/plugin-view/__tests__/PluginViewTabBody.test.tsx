// @vitest-environment jsdom
import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../../../../shared/ghost';
import type { TabKindHostContext } from '../../../types';
import { PluginViewTabBody } from '../PluginViewTabBody';

const mocks = vi.hoisted(() => ({
  installed: vi.fn(),
  runtime: vi.fn(),
  resource: vi.fn((_props: unknown) => <div data-testid="resource" />),
  panel: vi.fn(() => <div data-testid="panel" />),
  main: vi.fn((_props: unknown) => <div data-testid="main" />),
  error: vi.fn(() => <div data-testid="error" />),
}));

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: mocks.installed }));
vi.mock('@/cindy-brain/runtimeStates', () => ({ useGhostRuntimeState: mocks.runtime }));
vi.mock('@/cindy-brain/PluginUiView', () => ({ PluginUiView: mocks.resource }));
vi.mock('@/cindy-brain/ghostPanelBody', () => ({
  GhostChipPanelBody: mocks.panel,
  GhostWebviewBody: mocks.main,
  GhostPanelError: mocks.error,
}));

const ctx: TabKindHostContext = {
  tabId: 'one', sessionId: 'task', workdir: '/fixture', remoteHostId: null,
  patchState: vi.fn(), onVisibilityChange: vi.fn(), setCloseInterceptor: () => () => {},
};

it('routes named resources separately from the same plugin’s legacy panel and main page', () => {
  const ghost = {
    dir: '/plugins/notes',
    manifest: { id: 'notes', panel: { html: 'panel.html' }, mainView: { html: 'main.html', multiple: true } },
  } as InstalledGhost;
  mocks.installed.mockReturnValue([ghost]);
  mocks.runtime.mockReturnValue('running');
  const props = { ctx, state: { instanceId: 'notes' } };
  const view = render(<PluginViewTabBody {...props} />);
  expect(screen.getByTestId('panel')).toBeTruthy();

  view.rerender(<PluginViewTabBody {...props} state={{ ...props.state, view: 'main' }} />);
  expect(screen.queryByTestId('panel')).toBeNull();
  expect(screen.getByTestId('main')).toBeTruthy();
  expect(mocks.main.mock.lastCall?.[0]).toMatchObject({
    ghost, html: 'main.html', allowMultiple: true,
  });

  mocks.runtime.mockReturnValue('crashed');
  view.rerender(<PluginViewTabBody {...props} />);
  expect(screen.getByTestId('error')).toBeTruthy();

  const input = { selected: 'today' };
  view.rerender(<PluginViewTabBody {...props} state={{ ...props.state, resourceViewId: 'board', resourceInput: input }} />);
  expect(screen.queryByTestId('error')).toBeNull();
  expect(screen.queryByTestId('main')).toBeNull();
  expect(screen.getByTestId('resource')).toBeTruthy();
  expect(mocks.resource.mock.lastCall?.[0]).toMatchObject({
    ghost, viewId: 'board', sessionId: null, input, chrome: 'panel', sizing: 'fill',
  });
  view.unmount();
});
