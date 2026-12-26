import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import { NOTIFY_AVATAR_JPEG_MAX_LENGTH } from '@cindy/device-link';
import type { PortraitFingerprintTable } from '../../shared/companionPortraitFingerprint';
import { PORTRAIT_FINGERPRINT_SAMPLE_SIZE, matchPortraitFingerprint, portraitFingerprintSample } from '../../shared/companionPortraitFingerprint';
import fingerprints from '../../renderer/features/bots/animated-avatar/portraitFingerprints.json';

const readAvatarFile = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({ readFile: readAvatarFile }));
vi.mock('../cindy-media/blobStore.desktop', () => ({ resolveSafe: vi.fn(() => ({ absPath: '/managed/avatar.png' })) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getAppPath: () => '/app' } }));
import { encodeNotificationAvatar, notificationAvatar } from '../notificationAvatar';

const DESKTOP_ROOT = path.resolve(import.meta.dirname, '../../..');
const PORTRAIT_INDICES = Array.from({ length: 26 }, (_, index) => index);
const JPEG_TARGET_LENGTH = 960;

function pickerExport(index: number): Promise<Buffer> {
  if (index === 0) return sharp(path.join(DESKTOP_ROOT, 'src/renderer/assets/bot-presets/cindy.png')).resize(256, 256).png().toBuffer();
  const cell = index - 1;
  return sharp(path.join(DESKTOP_ROOT, 'resources/teammate-portrait-gallery.png'))
    .extract({ left: (cell % 5) * 314, top: Math.floor(cell / 5) * 314, width: 314, height: 314 })
    .resize(256, 256).png().toBuffer();
}

function managedUrl(seed: string): string {
  return `cindy-media://blobs/${seed.repeat(64)}.png`;
}

describe('notification avatars', () => {
  it('carries bundled identities and emoji without a network lookup', async () => {
    expect(await notificationAvatar('cindy://avatar/preset/cindy')).toEqual({ kind: 'preset', value: 'cindy' });
    expect(await notificationAvatar('🐸')).toEqual({ kind: 'symbol', value: '🐸' });
    expect(await notificationAvatar('cindy://avatar/unknown')).toBeUndefined();
    expect(await notificationAvatar('https://example.com/avatar.jpg')).toBeUndefined();
    expect(await notificationAvatar('/private/avatar.jpg')).toBeUndefined();
  });

  it('names every built-in portrait saved as an image and keeps a JPEG for older phones within the encrypted budget', async () => {
    for (const index of PORTRAIT_INDICES.slice(1)) {
      readAvatarFile.mockResolvedValueOnce(await pickerExport(index));
      const avatar = await notificationAvatar(managedUrl('d'));
      expect(avatar).toMatchObject({ kind: 'jpeg', builtin: `portrait-${index}` });
      expect((await sharp(Buffer.from(avatar!.value, 'base64')).metadata()).format).toBe('jpeg');
      const { relayValue, ...encrypted } = avatar!;
      expect(relayValue!.length).toBeLessThanOrEqual(NOTIFY_AVATAR_JPEG_MAX_LENGTH);
      const relayWidth = (await sharp(Buffer.from(relayValue!, 'base64')).metadata()).width;
      expect(relayWidth).toBe(index === 19 ? 56 : 72);
      expect(JSON.stringify(encrypted).length).toBeLessThanOrEqual(
        JSON.stringify({ kind: 'jpeg', value: 'x'.repeat(JPEG_TARGET_LENGTH) }).length,
      );
    }
  });

  it('sends the Cindy portrait saved as an image as the preset every phone already bundles', async () => {
    readAvatarFile.mockResolvedValueOnce(await pickerExport(0));
    expect(await notificationAvatar(managedUrl('e'))).toEqual({ kind: 'preset', value: 'cindy' });
  });

  it('ships phone artwork matching the portrait each identifier names', async () => {
    for (const index of PORTRAIT_INDICES) {
      const file = index === 0 ? 'src/renderer/assets/bot-presets/cindy.png' : `../mobile/assets/notification-portraits/portrait-${index}.jpg`;
      const { data, info } = await sharp(path.join(DESKTOP_ROOT, file))
        .resize(PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE).ensureAlpha().raw()
        .toBuffer({ resolveWithObject: true });
      expect(matchPortraitFingerprint(portraitFingerprintSample(data, info.width, info.height), fingerprints as PortraitFingerprintTable))
        .toMatchObject({ index, source: 'animated' });
    }
  });

  it('names the live black cat and sends its still portrait to older phones', async () => {
    const still = await sharp(path.join(DESKTOP_ROOT, 'resources/companion-preset-avatars/blackcat.jpg')).toBuffer();
    readAvatarFile.mockResolvedValueOnce(still);
    const avatar = await notificationAvatar('cindy://avatar/live/blackcat');
    expect(readAvatarFile.mock.lastCall?.[0]).toBe(path.join('/app', 'resources', 'companion-preset-avatars', 'blackcat.jpg'));
    expect(avatar).toMatchObject({ kind: 'jpeg', builtin: 'blackcat' });
    expect(avatar!.value.length).toBeLessThanOrEqual(JPEG_TARGET_LENGTH);
  });

  it('keeps a reply deliverable when the managed avatar is unavailable', async () => {
    readAvatarFile.mockRejectedValueOnce(new Error('Missing media'));
    expect(await notificationAvatar(`cindy-media://blobs/${'a'.repeat(64)}.png`)).toBeUndefined();
  });

  it('aborts slow avatar reads before they consume the reply preview window', async () => {
    vi.useFakeTimers();
    try {
      readAvatarFile.mockImplementationOnce((_path, { signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true });
      }));
      const result = notificationAvatar(`cindy-media://blobs/${'b'.repeat(64)}.png`);
      await vi.advanceTimersByTimeAsync(150);
      expect(await result).toBeUndefined();
      expect(readAvatarFile.mock.lastCall?.[1].signal.aborted).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('composites transparent and translucent artwork on gray while preserving opaque pixels', async () => {
    const pixels = Buffer.alloc(144 * 144 * 4);
    for (let y = 0; y < 144; y++) {
      for (let x = 0; x < 144; x++) {
        const radius = Math.hypot(x - 72, y - 72);
        const alpha = radius < 24 ? 255 : radius < 48 ? 128 : 0;
        pixels.set([25, 25, 25, alpha], (y * 144 + x) * 4);
      }
    }
    const input = await sharp(pixels, { raw: { width: 144, height: 144, channels: 4 } }).png().toBuffer();
    readAvatarFile.mockResolvedValueOnce(input);
    const result = await notificationAvatar(`cindy-media://blobs/${'c'.repeat(64)}.png`);
    expect(result?.kind).toBe('jpeg');
    expect(result).not.toHaveProperty('builtin');
    expect(result!.value.length).toBeLessThanOrEqual(2048);
    const { data, info } = await sharp(Buffer.from(result!.value, 'base64')).raw().toBuffer({ resolveWithObject: true });
    expect(info).toMatchObject({ width: 72, height: 72, channels: 3 });
    for (const [x, y, expected] of [[0, 0, 229], [54, 36, 127], [36, 36, 25]]) {
      const offset = (y * info.width + x) * info.channels;
      for (const channel of data.subarray(offset, offset + 3)) {
        expect(Math.abs(channel - expected)).toBeLessThan(10);
      }
    }
  });

  it('produces a bounded decodable thumbnail for a detailed uploaded portrait', async () => {
    const pixels = Buffer.alloc(256 * 256 * 3);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 197 + (i >> 5) * 53) % 256;
    const input = await sharp(pixels, { raw: { width: 256, height: 256, channels: 3 } }).png().toBuffer();
    const result = await encodeNotificationAvatar(input, sharp);
    expect(result?.kind).toBe('jpeg');
    expect(result!.value.length).toBeLessThanOrEqual(2048);
    const metadata = await sharp(Buffer.from(result!.value, 'base64')).metadata();
    expect(metadata.format).toBe('jpeg');
    expect(metadata.width).toBeLessThanOrEqual(72);
    expect(metadata.width).toBe(metadata.height);
  });

  it('targets the Agent-Net encrypted payload budget for realistic portraits instead of stopping near 2048 bytes', async () => {
    const pixels = Buffer.alloc(256 * 256 * 3);
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        const offset = (y * 256 + x) * 3;
        const dx = x - 128;
        const dy = y - 128;
        const r = Math.hypot(dx, dy);
        pixels[offset] = Math.round(128 + 90 * Math.sin(r / 11));
        pixels[offset + 1] = Math.round(128 + 80 * Math.cos((dx + dy) / 17));
        pixels[offset + 2] = Math.round(128 + 70 * Math.sin((dx - dy) / 13));
      }
    }
    const input = await sharp(pixels, { raw: { width: 256, height: 256, channels: 3 } }).png().toBuffer();
    const result = await encodeNotificationAvatar(input, sharp);
    expect(result?.kind).toBe('jpeg');
    expect(result!.value.length).toBeLessThanOrEqual(960);
  });
});
