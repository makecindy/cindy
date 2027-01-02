// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useProjectInfo } from '../useProjectInfo';

afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null);
  vi.unstubAllGlobals();
});

it('shares one read between subscribers and reads again when one mounts after a failure', async () => {
  setDataOwnerGeneration('owner-1', 2);
  const snapshot = vi.fn().mockRejectedValueOnce(new Error('snapshot failed')).mockResolvedValue({
    aliases: [], icons: {}, directories: {}, settingsSupported: true, settingsVersion: 12, platform: 'linux',
    ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 2 },
  });
  vi.stubGlobal('electronAPI', { localDb: { projectAliases: { snapshot, onChanged: () => () => {} } } });

  const first = renderHook(() => [useProjectInfo(null), useProjectInfo(null), useProjectInfo(null)]);
  await act(async () => {});
  expect(snapshot).toHaveBeenCalledTimes(1);
  expect(first.result.current[0]).toBeUndefined();

  renderHook(() => useProjectInfo(null));
  await act(async () => {});
  expect(snapshot).toHaveBeenCalledTimes(2);
  expect(first.result.current[0]).toMatchObject({ settingsVersion: 12 });
});
