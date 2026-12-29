import { describe, expect, it, vi } from 'vitest';
import { readJsonFixture } from './themeFreezeSupport';

const expectedColorIds = readJsonFixture<{ colors: { id: string }[] }>(
  import.meta.url,
  './fixtures/desktop-color-defaults.json',
).colors.map(color => color.id);

describe('generated effort inputs initialize without DOM or circular imports', () => {
  it.each(['effort-first', 'registry-first'])(
    '%s preserves registration order, caching and interpolation',
    async (order) => {
      // reset-modules: each case verifies a fresh process import order and singleton registry.
      vi.resetModules();
      expect(typeof document).toBe('undefined');
      if (order === 'registry-first') await import('../colors');
      const effort = await import('../effortTierColors');
      const { colorRegistry } = await import('../color-registry');
      const first = colorRegistry.getColors();
      await import('../colors');
      await import('../effortTierColors');
      expect(colorRegistry.getColors()).toEqual(first);
      expect(first.map(color => color.id)).toEqual(expectedColorIds);
      expect(first[0].id).toBe('surface');
      expect(effort.effortTierColor('high')).toBe('#3B82F6');
      expect(effort.effortTierColor('unknown')).toBe('#14B8A6');
      for (const [key, value] of Object.entries(effort.EFFORT_TIER_COLORS)) {
        for (const mode of ['light', 'dark'] as const)
          expect(colorRegistry.resolveDefault(`effort-tier-${key}`, mode)).toBe(value);
      }
      for (const [key, value] of Object.entries(effort.PRICE_TIER_COLORS)) {
        for (const mode of ['light', 'dark'] as const)
          expect(colorRegistry.resolveDefault(`price-tier-${key}`, mode)).toBe(value);
      }
    },
  );
});
