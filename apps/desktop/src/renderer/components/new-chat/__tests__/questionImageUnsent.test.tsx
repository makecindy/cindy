// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { collectUnsentWork } from '@/lib/unsentWork';
import { useQuestionImageAttachments } from '../useQuestionImageAttachments';

afterEach(cleanup);

it.each(['addClipboardImage', 'addImageFiles'] as const)('reports a picture until %s has finished', async (method) => {
  let finish!: (value: { url: string }) => void;
  const cacheImageFromBuffer = vi.fn(() => new Promise<{ url: string }>((resolve) => { finish = resolve; }));
  window.electronAPI = { cacheImageFromBuffer } as unknown as typeof window.electronAPI;
  const { result } = renderHook(() => useQuestionImageAttachments({ sessionId: 'task-1', enabled: true }));
  const bytes = new Uint8Array([1, 2, 3]);
  const file = Object.assign(new File([bytes], 'shot.png', { type: 'image/png' }), { arrayBuffer: async () => bytes.buffer });
  let adding!: Promise<boolean>;
  act(() => { adding = method === 'addImageFiles' ? result.current.addImageFiles([file]) : result.current.addClipboardImage(file); });
  await vi.waitFor(() => expect(cacheImageFromBuffer).toHaveBeenCalledOnce());
  expect(await collectUnsentWork()).toEqual(['attachment']);
  await act(async () => {
    finish({ url: 'cindy-media://blobs/shot.png' });
    await adding;
  });
  expect(result.current.attachments).toHaveLength(1);
  expect(await collectUnsentWork()).toEqual([]);
});
