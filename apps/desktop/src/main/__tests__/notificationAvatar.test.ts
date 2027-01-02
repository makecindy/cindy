import path from 'node:path';
import { assert, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import sharp from 'sharp';
import { NOTIFY_AVATAR_JPEG_MAX_LENGTH } from '@cindy/device-link';
import { notificationPayload } from '@cindy/agent-net-protocol';
import { notificationCandidates } from '@cindy/agent-net/portable';
import { LIVE_BLACK_CAT_AVATAR } from '../../shared/botAvatarValue';
import { buildBotGroupNotifyPayload, buildSessionNotifyPayload } from '../device-link/mobileNotify';

const readAvatarFile = vi.hoisted(() => vi.fn());
vi.mock('node:fs/promises', () => ({ readFile: readAvatarFile }));
vi.mock('../cindy-media/blobStore.desktop', () => ({ resolveSafe: vi.fn(() => ({ absPath: '/managed/avatar.png' })) }));
import { encodeNotificationAvatar, notificationAvatar } from '../notificationAvatar';

const DESKTOP_ROOT = path.resolve(import.meta.dirname, '../../..');

function pickerExport(index: number): Promise<Buffer> {
  if (index === 0) return sharp(path.join(DESKTOP_ROOT, 'src/renderer/assets/bot-presets/cindy.png')).resize(256, 256).png().toBuffer();
  const cell = index - 1;
  return sharp(path.join(DESKTOP_ROOT, 'resources/teammate-portrait-gallery.png'))
    .extract({ left: (cell % 5) * 314, top: Math.floor(cell / 5) * 314, width: 314, height: 314 })
    .resize(256, 256).png().toBuffer();
}

describe('notification avatars', () => {
  it('sends the Cindy portrait saved as an image as the preset every phone already bundles', async () => {
    readAvatarFile.mockResolvedValueOnce(await pickerExport(0));
    expect(await notificationAvatar(`cindy-media://blobs/${'e'.repeat(64)}.png`)).toEqual({ kind: 'preset', value: 'cindy' });
  });

  it('keeps a clearer Device Link image for every other built-in portrait', async () => {
    for (let index = 1; index < 26; index++) {
      readAvatarFile.mockResolvedValueOnce(await pickerExport(index));
      const avatar = await notificationAvatar(`cindy-media://blobs/${'d'.repeat(64)}.png`);
      assert(avatar?.relayValue);
      expect(avatar.kind).toBe('jpeg');
      expect(avatar.value.length).toBeLessThanOrEqual(960);
      expect(avatar.relayValue.length).toBeLessThanOrEqual(NOTIFY_AVATAR_JPEG_MAX_LENGTH);
      const { width } = await sharp(Buffer.from(avatar.relayValue, 'base64')).metadata();
      expect(width).toBeGreaterThanOrEqual(56);
    }
  });

  it('sends only the known live cat as a bundled JPEG within the notification budget', async () => {
    readAvatarFile.mockClear();
    const avatar = await notificationAvatar(LIVE_BLACK_CAT_AVATAR);
    assert(avatar?.kind === 'jpeg');
    expect(avatar.value.length).toBeLessThanOrEqual(960);
    const metadata = await sharp(Buffer.from(avatar.value, 'base64')).metadata();
    expect(metadata.format).toBe('jpeg');
    expect(metadata.width).toBe(metadata.height);
    expect(metadata.width).toBeLessThanOrEqual(72);
    expect(await notificationAvatar(`${LIVE_BLACK_CAT_AVATAR}/unknown`)).toBeUndefined();
    expect(readAvatarFile).not.toHaveBeenCalled();
  });

  it('keeps the live cat within the signed Agent-Net budget at the last 80-character preview', async () => {
    const uuid = '00000000-0000-4000-8000-000000000001';
    const desktop = 'a'.repeat(64);
    const reply = buildSessionNotifyPayload({
      sessionId: uuid, selfDeviceId: desktop, kind: 'done', title: '极简黑猫', reply: true,
      fallbackBody: 'Done', detail: '好'.repeat(80), teammateBotId: uuid,
      teammateAvatar: await notificationAvatar(LIVE_BLACK_CAT_AVATAR),
    });
    expect(reply.sender?.avatar?.kind).toBe('jpeg');
    const text = notificationPayload(`private:${uuid}`, desktop, 'b'.repeat(64), uuid, 1_800_000_000_000, {
      ...reply, recipientId: uuid, notificationId: uuid,
    });
    const signatureBytes = 64;
    expect(Buffer.byteLength(text) + signatureBytes).toBeLessThanOrEqual(1_889);
  });

  it.each(['cat', 'managed'] as const)('keeps the %s portrait and the longest fitting preview on a full-length topic link', async (portrait) => {
    const uuid = '00000000-0000-4000-8000-000000000001';
    const from = 'a'.repeat(64), to = 'b'.repeat(64), networkId = `private:${uuid}`;
    if (portrait === 'managed') {
      const image = readFileSync(new URL('../../renderer/assets/bot-presets/cindy.png', import.meta.url));
      readAvatarFile.mockResolvedValueOnce(await sharp(image).resize(256, 256).png().toBuffer());
    }
    const teammateAvatar = await notificationAvatar(portrait === 'cat' ? LIVE_BLACK_CAT_AVATAR : `cindy-media://blobs/${'c'.repeat(64)}.png`);
    const input = { notificationId: uuid, recipientId: uuid, ...buildSessionNotifyPayload({
      sessionId: uuid, selfDeviceId: from, teammateBotId: uuid, teammateAvatar, title: '我的小伙伴',
      threadRoot: { rootSessionId: uuid, rootClientId: uuid }, linkToTeammate: false,
      avatarOwner: 'owner', avatarTransport: 'agent-net', kind: 'done', reply: true,
      detail: '好🐱"\\'.repeat(48), fallbackBody: 'Done',
    }) };
    const size = (payload: ReturnType<typeof buildSessionNotifyPayload>) =>
      Buffer.byteLength(notificationPayload(networkId, from, to, uuid, 1_800_000_000_000, payload)) + 64;
    const firstFit = Array.from(notificationCandidates(input, { networkId, from, to })).find(p => size(p) <= 1_889);
    assert(firstFit?.body);
    expect(firstFit.sender?.avatar).toEqual(input.sender?.avatar);
    expect(firstFit.sender?.avatar?.kind).toBe('jpeg');
    expect(firstFit).toMatchObject({ deepLink: input.deepLink, collapseId: input.collapseId, action: input.action,
      notificationId: uuid, recipientId: uuid, sender: { id: input.sender?.id } });
    const next = Array.from(input.body!)[Array.from(firstFit.body).length]!;
    expect(input.body!.startsWith(firstFit.body + next)).toBe(true);
    expect(size({ ...firstFit, body: firstFit.body + next })).toBeGreaterThan(1_889);
    if (portrait === 'managed') expect(input.sender?.avatarKey).toHaveLength(32);
  });

  it('pairs a versioned cache key with one bounded fallback for session and group notifications', async () => {
    const value = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const pixels = Buffer.alloc(256 * 256 * 3);
    for (let i = 0; i < pixels.length; i++) pixels[i] = (i * 197 + (i >> 5) * 53) % 256;
    readAvatarFile.mockResolvedValueOnce(await sharp(pixels, { raw: { width: 256, height: 256, channels: 3 } }).png().toBuffer());
    const teammateAvatar = await notificationAvatar(value);
    assert(teammateAvatar);
    const uuid = '00000000-0000-4000-8000-000000000001';
    const opts = { sessionId: uuid, selfDeviceId: 'host', title: '伙伴', kind: 'done' as const, reply: true,
      teammateBotId: uuid, teammateAvatar, avatarOwner: JSON.stringify(['global', 'owner']), avatarTransport: 'agent-net' as const,
      detail: '好'.repeat(80), fallbackBody: 'Done' };
    const { sender } = buildSessionNotifyPayload(opts);
    const key = '7c3bf7e4583ec8c947f25845269f2b4d';
    expect(sender?.avatarKey).toBe(key);
    expect(buildBotGroupNotifyPayload({ ...opts, groupId: uuid, eventId: uuid, body: 'Reply' }).sender).toEqual(sender);
    expect(JSON.stringify(sender)).not.toContain('cindy-media');
    expect(Object.keys(sender!.avatar!).sort()).toEqual(['kind', 'value']);
    for (const avatarTransport of ['device-link', 'daemon', undefined] as const) {
      const fallback = { ...opts, avatarTransport };
      const value = avatarTransport === 'daemon' ? teammateAvatar.compactValue ?? teammateAvatar.value : teammateAvatar.value;
      const expected = { id: sender?.id, avatar: { kind: 'jpeg', value } };
      expect(buildSessionNotifyPayload(fallback).sender).toStrictEqual(expected);
      expect(buildBotGroupNotifyPayload({ ...fallback, groupId: uuid, eventId: uuid, body: 'Reply' }).sender).toStrictEqual(expected);
    }
    expect(buildSessionNotifyPayload({ ...opts, teammateAvatar: undefined }).sender).toEqual({ id: sender?.id });
    expect(buildSessionNotifyPayload({ ...opts, avatarOwner: 'other' }).sender?.avatarKey).not.toBe(key);
    const swapped = buildSessionNotifyPayload({ ...opts, teammateAvatar: { ...teammateAvatar, mediaVersion: value.replace('aaa', 'bbb') } });
    expect(swapped.sender?.id).toBe(sender?.id);
    expect(swapped.sender?.avatarKey).not.toBe(key);
    const desktop = 'a'.repeat(64);
    const reply = buildSessionNotifyPayload({ ...opts, selfDeviceId: desktop });
    expect(reply.sender?.avatarKey).not.toBe(key);
    const jpeg = reply.sender!.avatar!.value;
    expect(jpeg.length).toBeLessThanOrEqual(640);
    expect((await sharp(Buffer.from(jpeg, 'base64')).metadata()).format).toBe('jpeg');
    const signed = notificationPayload(`private:${uuid}`, desktop, 'b'.repeat(64), uuid, 1_800_000_000_000,
      { ...reply, notificationId: uuid, recipientId: uuid });
    expect(Buffer.byteLength(signed) + 64).toBeLessThanOrEqual(1_889);
  });

  it('carries bundled identities and emoji without a network lookup', async () => {
    expect(await notificationAvatar('cindy://avatar/preset/cindy')).toEqual({ kind: 'preset', value: 'cindy' });
    expect(await notificationAvatar('🐸')).toEqual({ kind: 'symbol', value: '🐸' });
    expect(await notificationAvatar('cindy://avatar/unknown')).toBeUndefined();
    expect(await notificationAvatar('https://example.com/avatar.jpg')).toBeUndefined();
    expect(await notificationAvatar('/private/avatar.jpg')).toBeUndefined();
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
