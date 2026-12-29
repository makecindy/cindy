import { describe, expect, it, vi } from 'vitest';
import { ipcRenderer } from 'electron';
import { createWallpaperOcclusionBridge } from '../wallpaperOcclusion';
import { WALLPAPER_OCCLUSION_CHANNEL } from '../../shared/wallpaperOcclusion';

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return { ipcRenderer: new EventEmitter() };
});

describe('wallpaper occlusion preload', () => {
  it('replays the latest boolean to late mounts without exposing IPC events or stale subscriptions', () => {
    const subscribe = createWallpaperOcclusionBridge();
    const publish = (value: unknown) => ipcRenderer.emit(WALLPAPER_OCCLUSION_CHANNEL, {}, value);
    const first = vi.fn();
    const second = vi.fn();
    publish(true);
    const off = subscribe(first);
    publish('false');
    publish(true);
    off();
    publish(false);
    const dispose = subscribe(second);
    publish(true);
    dispose();
    publish(false);
    expect(first.mock.calls).toEqual([[true]]);
    expect(second.mock.calls).toEqual([[false], [true]]);
  });
});
