import { readFile } from 'node:fs/promises';
import { getSharp } from './utils/lazySharp.js';
import { NOTIFY_AVATAR_JPEG_MAX_LENGTH, type NotifySender } from '@cindy/device-link';
import { isLiveBlackCatAvatar, isManagedBotAvatarUrl, isSingleBotAvatarGrapheme, BOT_AVATAR_MAX_BYTES } from '../shared/botAvatarValue';
import liveBlackCat from './assets/live-black-cat.jpg?inline';
import { resolveSafe } from './cindy-media/blobStore.desktop';

const liveBlackCatJpeg = liveBlackCat.split(',')[1];

export type NotificationAvatar = NonNullable<NotifySender['avatar']> & {
  mediaVersion?: string;
  compactValue?: string;
};

export async function notificationAvatar(value: string): Promise<NotificationAvatar | undefined> {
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
        return encodeNotificationAvatar(bytes, getSharp(), controller.signal, value);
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
const COMPACT_AVATAR_JPEG_TARGET_LENGTH = 640;

export async function encodeNotificationAvatar(
  bytes: Buffer,
  sharp: typeof import('sharp').default,
  signal?: AbortSignal,
  mediaVersion?: string,
): Promise<NotificationAvatar | undefined> {
  if (signal?.aborted) return undefined;
  const { data, info } = await sharp(bytes, { limitInputPixels: 16_777_216 })
    .rotate()
    .resize(72, 72, { fit: 'cover' })
    .flatten({ background: '#e5e5e5' })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const encode = async (size: number, quality: number) => {
    const jpeg = await sharp(data, { raw: info }).resize(size, size).jpeg({ quality }).toBuffer();
    return jpeg.toString('base64');
  };
  let value: string | undefined;
  for (const [size, quality] of [[72, 65], [72, 48], [56, 50], [56, 38], [48, 40], [40, 35]]) {
    if (signal?.aborted) return undefined;
    const candidate = await encode(size, quality);
    if (candidate.length <= NOTIFY_AVATAR_JPEG_MAX_LENGTH && (!value || candidate.length < value.length)) {
      value = candidate;
    }
    if (value && value.length <= AGENT_NET_AVATAR_JPEG_TARGET_LENGTH) break;
  }
  if (!value) return undefined;
  if (!mediaVersion) return { kind: 'jpeg', value };
  if (value.length > COMPACT_AVATAR_JPEG_TARGET_LENGTH) {
    for (const [size, quality] of [[40, 44], [32, 36], [32, 26], [24, 34]]) {
      if (signal?.aborted) return undefined;
      const compactValue = await encode(size, quality);
      if (compactValue.length <= COMPACT_AVATAR_JPEG_TARGET_LENGTH) {
        return { kind: 'jpeg', value, mediaVersion, compactValue };
      }
    }
  }
  return { kind: 'jpeg', value, mediaVersion };
}
