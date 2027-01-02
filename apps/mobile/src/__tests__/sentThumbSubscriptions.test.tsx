// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import {
  ensureSentAttachmentThumbsHydrated, registerSentAttachmentThumb,
  useSentAttachmentThumbsVersion, useSentAttachmentThumbUri,
} from '@/session/sentAttachmentThumbStore';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: { getItem: async () => null, setItem: async () => {} },
}));

it('updates only the matching image and an open gallery on thumbnail writes', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  setMobileAuthOwner('viewer');
  const deps = {
    documentDirectory: async () => 'file:///doc/', readDirectory: async () => [],
    makeDirectory: async () => {}, statSize: async () => 100,
    remove: async () => {}, copy: async () => {},
  };
  await ensureSentAttachmentThumbsHydrated(deps);
  const host = document.createElement('div');
  const root = createRoot(host);
  const gallery = vi.fn();
  const image = vi.fn();
  const target = 'cindy-oss-attach://m/photo';
  function Gallery({ open }: { open: boolean }) {
    gallery(useSentAttachmentThumbsVersion(open));
    return null;
  }
  function Image() {
    const uri = useSentAttachmentThumbUri(target);
    image(uri);
    return <span>{uri}</span>;
  }
  const show = (open: boolean) => act(() => root.render(<><Gallery open={open} /><Image /></>));
  const write = (ref: string) => act(async () => registerSentAttachmentThumb(ref, 'file:///original.jpg', deps));
  try {
    show(false);
    await write('cindy-oss-attach://m/other');
    expect(image).toHaveBeenCalledOnce();
    await write(target);
    expect(image).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('file:///doc/');
    expect(gallery).toHaveBeenCalledOnce();
    show(true);
    expect(gallery.mock.lastCall?.[0]).toBeGreaterThan(0);
    gallery.mockClear();
    await write('cindy-oss-attach://m/new');
    expect(gallery).toHaveBeenCalledOnce();
    act(() => { setMobileAuthOwner('another'); });
    expect(host.textContent).toBe('');
  } finally {
    act(() => root.unmount());
  }
});
