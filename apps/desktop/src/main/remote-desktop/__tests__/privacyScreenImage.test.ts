import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  settings: {
    privacyScreenImage: 'default',
    privacyScreenImageUrl: '',
    privacyScreenCustomImageUrl: '',
  },
  ensure: vi.fn(),
  prepare: vi.fn(),
  ingest: vi.fn(),
  writeImage: vi.fn(),
  writeCustom: vi.fn(),
  recycle: vi.fn(),
  recycleClient: vi.fn(),
  readRefs: vi.fn(),
  showOpenDialog: vi.fn(),
  readBounded: vi.fn(),
}));

vi.mock('electron', () => ({ dialog: { showOpenDialog: h.showOpenDialog } }));
vi.mock('../../custom-wallpaper', () => ({
  prepareWallpaperImage: h.prepare,
  recycleAppearanceWallpapers: h.recycle,
}));
vi.mock('../../wallpaper-video', () => ({ ensureWallpaperImage: h.ensure }));
vi.mock('../../window-behavior-settings-store', () => ({
  readWindowBehaviorSettings: () => h.settings,
  readWindowBehaviorSettingsStrict: () => h.settings,
  writePrivacyScreenImage: h.writeImage,
  writePrivacyScreenCustomImage: h.writeCustom,
}));
vi.mock('../../cindy-media/ingest', () => ({ ingestClientWallpaper: h.ingest }));
vi.mock('../../cindy-media/clientWallpaperLock', () => ({
  withClientWallpaperLock: async (action: () => Promise<unknown>) => action(),
}));
vi.mock('../../cindy-media/recycler', () => ({ recycleClientWallpapers: h.recycleClient }));
vi.mock('../../custom-wallpaper-settings', () => ({
  readReferencedClientWallpaperUrls: h.readRefs,
}));
vi.mock('../../utils/readBoundedFile', () => ({ readBoundedFileNoFollow: h.readBounded }));
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn() }),
}));

import { importPrivacyScreenImage, setPrivacyScreenImage } from '../privacyScreenImage';

const preset = `cindy-media://client-wallpaper/${'b'.repeat(64)}.webp`;
const custom = `cindy-media://client-wallpaper/${'c'.repeat(64)}.webp`;

beforeEach(() => {
  h.settings = {
    privacyScreenImage: 'default',
    privacyScreenImageUrl: '',
    privacyScreenCustomImageUrl: '',
  };
  h.ensure.mockReset();
  h.prepare.mockReset().mockResolvedValue(Buffer.from('webp'));
  h.ingest.mockReset().mockResolvedValue({ url: custom });
  h.writeImage.mockReset();
  h.writeCustom.mockReset();
  h.recycle.mockReset().mockResolvedValue(undefined);
  h.recycleClient.mockReset().mockResolvedValue(undefined);
  h.readRefs.mockReset().mockReturnValue([custom]);
  h.showOpenDialog.mockReset().mockResolvedValue({ canceled: true, filePaths: [] });
  h.readBounded.mockReset();
});

describe('privacy screen image setting', () => {
  it('persists a downloaded wallpaper preset and releases unreferenced media', async () => {
    h.ensure.mockResolvedValue(preset);
    await setPrivacyScreenImage({ kind: 'wallpaper', id: 'cindy-whisper' });
    expect(h.ensure).toHaveBeenCalledWith('cindy-whisper');
    expect(h.writeImage).toHaveBeenCalledWith({ kind: 'wallpaper', id: 'cindy-whisper' }, preset);
    expect(h.recycle).toHaveBeenCalledOnce();
  });

  it('reports a failed preset download instead of saving a broken cover', async () => {
    h.ensure.mockResolvedValue(null);
    await expect(setPrivacyScreenImage({ kind: 'wallpaper', id: 'cindy-whisper' }))
      .rejects.toThrow('Wallpaper image unavailable');
    expect(h.writeImage).not.toHaveBeenCalled();
  });

  it('requires an imported image before the custom option can be selected', async () => {
    await expect(setPrivacyScreenImage({ kind: 'custom' })).rejects.toThrow('Choose an image first');
    h.settings.privacyScreenCustomImageUrl = custom;
    await setPrivacyScreenImage({ kind: 'custom' });
    expect(h.writeImage).toHaveBeenCalledWith({ kind: 'custom' }, custom);
  });

  it('clears the active cover for the default illustration', async () => {
    await setPrivacyScreenImage({ kind: 'default' });
    expect(h.writeImage).toHaveBeenCalledWith({ kind: 'default' }, '');
  });

  it('imports a local picture into the wallpaper media scope', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/tmp/cover.png'] });
    h.readBounded.mockResolvedValue(Buffer.from('png'));
    await importPrivacyScreenImage({} as never);
    expect(h.prepare).toHaveBeenCalledWith(Buffer.from('png'));
    expect(h.ingest).toHaveBeenCalledWith({ buffer: Buffer.from('webp'), mimeType: 'image/webp' });
    expect(h.writeCustom).toHaveBeenCalledWith(custom);
    expect(h.recycle).toHaveBeenCalledOnce();
  });

  it('keeps the current cover when the picker is cancelled', async () => {
    await importPrivacyScreenImage({} as never);
    expect(h.readBounded).not.toHaveBeenCalled();
    expect(h.writeCustom).not.toHaveBeenCalled();
  });

  it('recycles the ingested picture when saving its reference fails', async () => {
    h.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['/tmp/cover.png'] });
    h.readBounded.mockResolvedValue(Buffer.from('png'));
    h.writeCustom.mockRejectedValueOnce(new Error('write failed'));
    await expect(importPrivacyScreenImage({} as never)).rejects.toThrow('write failed');
    expect(h.recycleClient).toHaveBeenCalledWith([custom], '.webp');
    expect(h.recycle).not.toHaveBeenCalled();
  });
});
