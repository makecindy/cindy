import { expect, it, vi } from 'vitest';

it('loads the guide only on demand, sharing requests and retrying a failed load', async () => {
  const load = vi.fn(() => vi.importActual<typeof import('../../../shared/forgeGuide/forgeGuide.js')>('../../../shared/forgeGuide/forgeGuide.js'));
  vi.doMock('../../../shared/forgeGuide/forgeGuide.js', load);
  const { loadForgeGuide } = await import('../forge.js');
  expect(load).toHaveBeenCalledTimes(0);

  load.mockRejectedValueOnce(new Error('guide unavailable'));
  const failed = loadForgeGuide();
  expect(loadForgeGuide()).toBe(failed);
  await expect(failed).rejects.toThrow();
  expect(load).toHaveBeenCalledTimes(1);

  const retry = loadForgeGuide();
  expect(loadForgeGuide()).toBe(retry);
  const guide = await retry;
  expect(guide.FORGE_GUIDE).toContain('## 4.23');
  expect(guide.FORGE_PAGE_MANUAL.length).toBeGreaterThan(0);
  expect(loadForgeGuide()).toBe(retry);
  expect(load).toHaveBeenCalledTimes(2);
});
