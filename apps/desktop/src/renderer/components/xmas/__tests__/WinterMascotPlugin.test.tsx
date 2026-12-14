// @vitest-environment jsdom

import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WinterCap } from '../WinterDecor';

const state = vi.hoisted(() => ({ season: false, shown: true, enabled: true, approved: true }));
vi.mock('@/hooks/useLimitedAppearancePreference', () => ({
  useActiveLimitedAppearance: () => state.season ? 'christmas' : null,
  useLimitedAppearanceMascot: () => ({ shown: state.shown }),
}));
vi.mock('../WinterSnowcapArt', () => ({ WinterSnowcapArt: () => <span data-snow /> }));
vi.mock('../WinterMascot', () => ({ WinterMascot: () => <span data-cat /> }));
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

afterEach(cleanup);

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
  expect(!!container.querySelector('[data-snow]')).toBe(season);
  rerender(<WinterCap editor={null} mascot={false} />);
  expect(container.querySelector('[data-cat]')).toBeNull();
});
