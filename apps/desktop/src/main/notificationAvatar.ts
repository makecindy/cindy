import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import { getSharp } from './utils/lazySharp.js';
import { NOTIFY_AVATAR_JPEG_MAX_LENGTH } from '@cindy/device-link';
import { isLiveBlackCatAvatar, isManagedBotAvatarUrl, isSingleBotAvatarGrapheme, BOT_AVATAR_MAX_BYTES } from '../shared/botAvatarValue';
import {
  PORTRAIT_FINGERPRINT_SAMPLE_SIZE,
  matchPortraitFingerprint,
  portraitFingerprintSample,
  type PortraitFingerprintTable,
} from '../shared/companionPortraitFingerprint';
import portraitFingerprints from '../renderer/features/bots/animated-avatar/portraitFingerprints.json';
import { resolveSafe } from './cindy-media/blobStore.desktop';
import type { EncodedNotifyAvatar } from './device-link/notifyFallback';

type Sharp = typeof import('sharp').default;

const BLACK_CAT_BUILTIN = 'blackcat';
const CINDY_BUILTIN = 'portrait-0';
const MAX_INPUT_PIXELS = 16_777_216;
const WORKING_SIZE = 256;

function blackCatPath(): string {
  const root = app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources');
  return path.join(root, 'companion-preset-avatars', 'blackcat.jpg');
}

async function identifyBuiltinPortrait(bytes: Buffer, sharp: Sharp): Promise<string | undefined> {
  try {
    const { data, info } = await sharp(bytes)
      .resize(PORTRAIT_FINGERPRINT_SAMPLE_SIZE, PORTRAIT_FINGERPRINT_SAMPLE_SIZE, { fit: 'fill' })
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const match = matchPortraitFingerprint(
      portraitFingerprintSample(data, info.width, info.height),
      portraitFingerprints as PortraitFingerprintTable,
    );
    return match ? `portrait-${match.index}` : undefined;
  } catch {
    return undefined;
  }
}

export async function notificationAvatar(value: string): Promise<EncodedNotifyAvatar | undefined> {
  const preset = /^cindy:\/\/avatar\/preset\/(cindy|dash|lizi)$/.exec(value.toLowerCase())?.[1];
  if (preset) return { kind: 'preset', value: preset };
  if (value.length <= 32 && isSingleBotAvatarGrapheme(value)) return { kind: 'symbol', value };
  const blackCat = isLiveBlackCatAvatar(value);
  if (!blackCat && !isManagedBotAvatarUrl(value)) return undefined;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => {
        const bytes = await readFile(blackCat ? blackCatPath() : resolveSafe(value).absPath, { signal: controller.signal });
        if (controller.signal.aborted || bytes.length > BOT_AVATAR_MAX_BYTES) return undefined;
        const sharp = getSharp();
        const working = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS })
          .rotate()
          .resize(WORKING_SIZE, WORKING_SIZE, { fit: 'cover' })
          .png({ compressionLevel: 1 })
          .toBuffer();
        const builtin = blackCat ? BLACK_CAT_BUILTIN : await identifyBuiltinPortrait(working, sharp);
        if (builtin === CINDY_BUILTIN) return { kind: 'preset' as const, value: 'cindy' };
        const targetLength = AGENT_NET_AVATAR_JPEG_TARGET_LENGTH - (builtin ? `,"builtin":"${builtin}"`.length : 0);
        const avatar = await encodeNotificationAvatar(working, sharp, controller.signal, targetLength);
        return avatar && builtin ? { ...avatar, builtin } : avatar;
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
  sharp: Sharp,
  signal?: AbortSignal,
  targetLength = AGENT_NET_AVATAR_JPEG_TARGET_LENGTH,
): Promise<EncodedNotifyAvatar | undefined> {
  let relayValue: string | undefined;
  let fallback: string | undefined;
  for (const [size, quality] of [[72, 65], [72, 48], [56, 50], [56, 38], [48, 40], [40, 35]]) {
    if (signal?.aborted) return undefined;
    const jpeg = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate()
      .resize(size, size, { fit: 'cover' })
      .flatten({ background: '#e5e5e5' })
      .jpeg({ quality })
      .toBuffer();
    const value = jpeg.toString('base64');
    if (value.length <= NOTIFY_AVATAR_JPEG_MAX_LENGTH) {
      relayValue ??= value;
      if (!fallback || value.length < fallback.length) fallback = value;
    }
    if (value.length <= targetLength) {
      fallback = value;
      break;
    }
  }
  return fallback ? { kind: 'jpeg', value: fallback, relayValue } : undefined;
}
