// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { HIDDEN_ANIMATION_ATTR } from '@/lib/hiddenAnimationGate';
import { MODEL_GROUPS_DEFAULTS } from '../../../../shared/modelGroups';
import { useModelGroups } from '../modelGroupsClient';

let pushShares: (() => void) | undefined;
let pushProviders: (() => void) | undefined;
const get = vi.fn(async () => ({ ...MODEL_GROUPS_DEFAULTS }));

beforeEach(() => {
  setDataOwnerGeneration('recipient', 1);
  get.mockClear();
  Object.assign(window, {
    electronAPI: {
      modelGroups: { get },
      maker: { onProvidersChanged: (listener: () => void) => { pushProviders = listener; return () => undefined; } },
      providerShare: { onReceivedChanged: (listener: () => void) => { pushShares = listener; return () => undefined; } },
    },
  });
});

afterEach(() => {
  cleanup();
  document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
  setDataOwnerGeneration(null);
});

const run = (action: (() => void) | undefined) => act(async () => { action?.(); await Promise.resolve(); });
const setHidden = (hidden: boolean) => run(() => {
  if (hidden) document.documentElement.setAttribute(HIDDEN_ANIMATION_ATTR, 'true');
  else document.documentElement.removeAttribute(HIDDEN_ANIMATION_ATTR);
});

async function mountLoaded() {
  const hook = renderHook(() => useModelGroups());
  await waitFor(() => expect(hook.result.current.loaded).toBe(true));
  get.mockClear();
  return hook;
}

it('reads smart routes once after hidden share repeats instead of on each one', async () => {
  await mountLoaded();
  await run(pushShares);
  expect(get).toHaveBeenCalledTimes(1);

  await setHidden(true);
  await run(pushShares);
  await run(pushShares);
  await run(pushShares);
  expect(get).toHaveBeenCalledTimes(1);

  await setHidden(false);
  expect(get).toHaveBeenCalledTimes(2);

  await setHidden(true);
  await setHidden(false);
  expect(get).toHaveBeenCalledTimes(2);
});

it('still reads provider changes immediately while hidden', async () => {
  await mountLoaded();
  await setHidden(true);
  await run(pushProviders);
  expect(get).toHaveBeenCalledTimes(1);
});

it('drops the owed read when the last reader unmounts before the window returns', async () => {
  const hook = await mountLoaded();
  await setHidden(true);
  await run(pushShares);
  hook.unmount();
  await setHidden(false);
  expect(get).not.toHaveBeenCalled();
});
