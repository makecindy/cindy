// @vitest-environment jsdom

import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { WinterCap, WinterFieldCap } from '../WinterLayer';

const settings = vi.hoisted(() => ({ snow: false, pet: false }));
vi.mock('@/cindy-brain/PluginUiContributions', () => ({
  useComposerPet: () => settings.pet ? {} : null,
}));
vi.mock('@/hooks/useLimitedAppearancePreference', () => ({
  useLimitedAppearanceMascot: () => ({ shown: false }),
  useActiveLimitedAppearance: () => settings.snow ? 'christmas' : null,
}));
afterEach(cleanup);

it('mounts only when selected and yields both composers to a plugin pet', async () => {
  const layers = () => <><WinterCap editor={null} mascot /><WinterFieldCap field={null} mascot /></>;
  const view = render(layers());
  expect(view.container.childElementCount).toBe(0);
  settings.snow = true;
  view.rerender(layers());
  await waitFor(() => expect(view.container.querySelectorAll('.winter-cap')).toHaveLength(2));
  settings.pet = true;
  view.rerender(layers());
  expect(view.container.childElementCount).toBe(0);
  settings.pet = false;
  view.rerender(layers());
  await waitFor(() => expect(view.container.querySelectorAll('.winter-cap')).toHaveLength(2));
  settings.snow = false;
  view.rerender(layers());
  expect(view.container.childElementCount).toBe(0);
});
