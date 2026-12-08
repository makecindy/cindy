import { BOT_AVATAR_MAX_BYTES, portableBotAvatarOrFallback } from '../../shared/botAvatarValue.js';
import { fetchPublicImageBytes } from '../im/publicImageFetch.js';
import { validateBotAvatarBuffer } from '../localDb/ipc/botAvatarBytes.js';
import { isUnreachable } from './types.js';

const AVATAR_FETCH_TIMEOUT_MS = 15_000;

export type RestoredCloudAvatar = { portable: string; fallback?: boolean } | { imageBase64: string };

const TRANSIENT_FETCH = /^(fetch failed|network error|terminated)$/;

function walkDownloadErrors(error: unknown, visit: (error: unknown) => boolean, depth = 0): boolean {
  if (depth > 4 || !(error instanceof Error)) return false;
  if (visit(error) || walkDownloadErrors(error.cause, visit, depth + 1)) return true;
  const nested = (error as { errors?: unknown }).errors;
  return Array.isArray(nested) && nested.some((item) => walkDownloadErrors(item, visit, depth + 1));
}

function transportMaySucceedLater(error: Error): boolean {
  if (error.name === 'AbortError' || error.name === 'TimeoutError' || error.message === 'OWNER_CHANGED') return true;
  if (TRANSIENT_FETCH.test(error.message)) return true;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' && /^(ECONN|ENET|EAI_|ETIMEDOUT|EHOST|EPIPE|UND_ERR_)/.test(code);
}

export function avatarDownloadMaySucceedLater(error: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (isUnreachable(error)) return true;
  if (error instanceof Error) {
    const status = Number(/^remote image request failed: HTTP (\d+)$/.exec(error.message)?.[1]);
    if (status) return status >= 500 || status === 408 || status === 429;
  }
  return walkDownloadErrors(error, (nested) => nested instanceof Error && transportMaySucceedLater(nested));
}

export async function restoreCloudAvatar(
  avatar: string | null,
  signal?: AbortSignal,
  options: { fallbackOnTransient?: boolean } = {},
): Promise<RestoredCloudAvatar> {
  if (!avatar?.startsWith('https://')) {
    const portable = portableBotAvatarOrFallback(avatar);
    return portable === avatar ? { portable } : { portable, fallback: true };
  }
  try {
    const { buffer } = await fetchPublicImageBytes(avatar, BOT_AVATAR_MAX_BYTES, undefined, { signal, timeoutMs: AVATAR_FETCH_TIMEOUT_MS });
    validateBotAvatarBuffer(Buffer.from(buffer));
    return { imageBase64: Buffer.from(buffer).toString('base64') };
  } catch (error) {
    if (error instanceof Error && error.message === 'OWNER_CHANGED') throw error;
    if (signal?.aborted) throw new Error('AVATAR_UNAVAILABLE');
    if (avatarDownloadMaySucceedLater(error, signal) && !options.fallbackOnTransient) throw new Error('AVATAR_UNAVAILABLE');
    return { portable: portableBotAvatarOrFallback(null), fallback: true };
  }
}
