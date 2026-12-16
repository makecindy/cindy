// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WinterCap } from '../WinterDecor';
import { usePluginUiControlStates } from '@/cindy-brain/pluginUiControls';

const state = vi.hoisted(() => ({ season: false, shown: true, enabled: true, approved: true }));
vi.mock('@/cindy-brain/pluginUiControls', () => ({ usePluginUiControlStates: vi.fn(() => []) }));
vi.mock('@/hooks/useLimitedAppearancePreference', () => ({
  useActiveLimitedAppearance: () => state.season ? 'christmas' : null,
  useLimitedAppearanceMascot: () => ({ shown: state.shown }),
}));
vi.mock('../WinterSnowcapArt', () => ({ WinterSnowcapArt: () => <span data-snow /> }));
vi.mock('../WinterMascot', () => ({
  WinterMascot: ({ seasonal }: { seasonal: boolean }) => <span data-cat={seasonal ? 'holiday' : 'daily'} />,
}));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: (enabled: boolean) => enabled ? [{
    manifest: { id: 'test-cat', mcpApps: {
      ui: { resources: [{ uri: 'ui://chat', file: 'chat.html' }], tools: {} },
      host: {
        views: [{ id: 'chat', title: 'Chat', resourceUri: 'ui://chat' }],
        contributions: [{ id: 'cat', title: 'Chat', position: 'window.mascot', view: 'chat' }],
      },
    } },
    enabled: state.enabled,
    approval: { state: state.approved ? 'approved' : 'invalid' },
  }] : [],
}));

afterEach(() => {
  cleanup();
  vi.mocked(usePluginUiControlStates).mockReset();
});

it.each([
  [false, true, true, true, true],
  [false, true, false, true, false],
  [false, true, true, false, false],
  [false, false, true, true, false],
  [true, true, false, false, true],
  [true, false, true, true, false],
])('respects season=%s shown=%s enabled=%s approved=%s', (season, shown, enabled, approved, showCat) => {
  Object.assign(state, { season, shown, enabled, approved });
  const { container, rerender } = render(<WinterCap editor={null} mascot />);
  expect(!!container.querySelector('[data-cat]')).toBe(showCat);
  if (showCat) expect(container.querySelector('[data-cat]')?.getAttribute('data-cat')).toBe(season ? 'holiday' : 'daily');
  expect(!!container.querySelector('[data-snow]')).toBe(season);
  rerender(<WinterCap editor={null} mascot={false} />);
  expect(container.querySelector('[data-cat]')).toBeNull();
});

it('keeps observing a hidden or disabled action until approval is revoked', () => {
  Object.assign(state, { season: false, shown: true, enabled: true, approved: true });
  const controls = vi.mocked(usePluginUiControlStates);
  controls.mockReturnValue([{ visible: false }]);
  const { container, rerender } = render(<WinterCap editor={null} mascot />);
  const interest = [{ instanceId: 'test-cat', id: 'cat', sessionId: null }];
  expect(controls).toHaveBeenLastCalledWith(interest, true);
  expect(container.querySelector('[data-cat]')).toBeNull();
  controls.mockReturnValue([{ visible: true, disabled: true }]);
  rerender(<WinterCap editor={null} mascot />);
  expect(controls).toHaveBeenLastCalledWith(interest, true);
  expect(container.querySelector('[data-cat]')).toBeNull();
  controls.mockReturnValue([{ visible: true, disabled: false }]);
  rerender(<WinterCap editor={null} mascot />);
  expect(container.querySelector('[data-cat]')).not.toBeNull();
  state.approved = false;
  rerender(<WinterCap editor={null} mascot />);
  expect(controls).toHaveBeenLastCalledWith([], true);
  expect(container.querySelector('[data-cat]')).toBeNull();
});
