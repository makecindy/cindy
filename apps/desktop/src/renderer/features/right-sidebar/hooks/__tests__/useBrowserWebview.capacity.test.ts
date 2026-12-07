// @vitest-environment jsdom
// #16277: exercise the actual pool and hook admission handshake. Releasing a
// protection must unblock the waiting visible page without closing another tab.
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { browserWebviewPool } from '../../lib/browserWebviewPool';
import { useBrowserWebview } from '../useBrowserWebview';

afterEach(() => { cleanup(); browserWebviewPool.releaseAll(); });

it.each(['retention', 'automation'] as const)('admits the waiting page when %s protection is released', async (kind) => {
  const originals = Array.from({ length: 5 }, (_, i) => browserWebviewPool.acquire(`protected-${i}`));
  for (const entry of originals) {
    if (kind === 'retention') browserWebviewPool.setRetained(entry.tabId, true);
    else browserWebviewPool.pinForAutomation(entry.tabId);
  }
  const view = renderHook(() => useBrowserWebview('waiting', 'source', true));
  expect(view.result.current.crash?.reason).toBe('capacity-protected');
  expect(browserWebviewPool.peek('waiting')).toBeNull();
  act(() => {
    if (kind === 'retention') browserWebviewPool.setRetained('protected-0', false);
    else browserWebviewPool.unpinForAutomation('protected-0');
  });
  await waitFor(() => expect(view.result.current.wrapper).toBe(browserWebviewPool.peek('waiting')?.wrapper));
  expect(view.result.current.wrapper).not.toBeNull();
  expect(view.result.current.crash).toBeNull();
  for (const entry of originals.slice(1)) expect(browserWebviewPool.peek(entry.tabId)).toBe(entry);
  expect(browserWebviewPool.inspectTabIds()).toHaveLength(5);
});
