import { readFile } from 'node:fs/promises';
import { getSharp } from './utils/lazySharp.js';
import { NOTIFY_AVATAR_JPEG_MAX_LENGTH, type NotifySender } from '@cindy/device-link';
import { isLiveBlackCatAvatar, isManagedBotAvatarUrl, isSingleBotAvatarGrapheme, BOT_AVATAR_MAX_BYTES } from '../shared/botAvatarValue';
import liveBlackCat from './assets/live-black-cat.jpg?inline';
import { resolveSafe } from './cindy-media/blobStore.desktop';

const liveBlackCatJpeg = liveBlackCat.split(',')[1];

export async function notificationAvatar(value: string): Promise<NotifySender['avatar']> {
  if (isLiveBlackCatAvatar(value) && liveBlackCatJpeg) return { kind: 'jpeg', value: liveBlackCatJpeg };
  const preset = /^cindy:\/\/avatar\/preset\/(cindy|dash|lizi)$/.exec(value.toLowerCase())?.[1];
  if (preset) return { kind: 'preset', value: preset };
  if (value.length <= 32 && isSingleBotAvatarGrapheme(value)) return { kind: 'symbol', value };
  if (!isManagedBotAvatarUrl(value)) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const bytes = await readFile(resolveSafe(value).absPath, { signal: controller.signal });
        if (controller.signal.aborted || bytes.length > BOT_AVATAR_MAX_BYTES) return undefined;
        return encodeNotificationAvatar(bytes, getSharp(), controller.signal);
      })(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => { controller.abort(); resolve(undefined); }, 150);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const AGENT_NET_AVATAR_JPEG_TARGET_LENGTH = 960;

export async function encodeNotificationAvatar(
  bytes: Buffer,
  sharp: typeof import('sharp').default,
  signal?: AbortSignal,
): Promise<NotifySender['avatar']> {
  let fallback: NotifySender['avatar'];
  for (const [size, quality] of [[72, 65], [72, 48], [56, 50], [56, 38], [48, 40], [40, 35]]) {
    if (signal?.aborted) return undefined;
    const jpeg = await sharp(bytes, { limitInputPixels: 16_777_216 })
      .rotate()
      .resize(size, size, { fit: 'cover' })
      .flatten({ background: '#e5e5e5' })
      .jpeg({ quality })
      .toBuffer();
    const value = jpeg.toString('base64');
    if (value.length <= AGENT_NET_AVATAR_JPEG_TARGET_LENGTH) return { kind: 'jpeg', value };
    if (value.length <= NOTIFY_AVATAR_JPEG_MAX_LENGTH && (!fallback || value.length < fallback.value.length)) {
      fallback = { kind: 'jpeg', value };
    }
  }
  return fallback;
}
