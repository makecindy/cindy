import {
  REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES,
  REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT,
  REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
  parseRemoteDesktopThumbnailRequest,
  type RemoteDesktopThumbnailAttention,
  type RemoteDesktopThumbnailResponse,
  type RemoteDesktopThumbnailScreenTarget,
} from '@cindy/device-link';

/** Structural subset of Electron NativeImage so host encoding is unit-testable without Electron. */
export interface ThumbnailImageLike {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(options: { width?: number; height?: number }): ThumbnailImageLike;
  toJPEG(quality: number): Buffer;
}

export interface EncodedThumbnail {
  dataBase64: string;
  width: number;
  height: number;
  bytes: number;
}

export function encodeThumbnailImage(
  source: ThumbnailImageLike,
  maxWidth = REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
  maxBytes = REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES,
  maxHeight = REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT,
): EncodedThumbnail | null {
  if (source.isEmpty()) return null;
  const clampedMaxWidth = Math.min(REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH, Math.max(1, Math.floor(maxWidth)));
  const clampedMaxHeight = Math.min(REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT, Math.max(1, Math.floor(maxHeight)));
  const clampedMaxBytes = Math.min(REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES, Math.max(1, Math.floor(maxBytes)));

  let image = source;
  const initial = image.getSize();
  if (initial.width <= 0 || initial.height <= 0) return null;

  const fitScale = Math.min(1, clampedMaxWidth / initial.width, clampedMaxHeight / initial.height);
  if (fitScale < 1) {
    image = image.resize({
      width: Math.max(1, Math.floor(initial.width * fitScale)),
      height: Math.max(1, Math.floor(initial.height * fitScale)),
    });
  }

  const qualities = [60, 48, 36];
  for (let shrinkAttempt = 0; shrinkAttempt < 4; shrinkAttempt++) {
    const size = image.getSize();
    if (size.width <= 0 || size.height <= 0) return null;
    for (const quality of qualities) {
      const jpeg = image.toJPEG(quality);
      if (jpeg.byteLength > 0 && jpeg.byteLength <= clampedMaxBytes) {
        return {
          dataBase64: jpeg.toString('base64'),
          width: Math.min(clampedMaxWidth, size.width),
          height: Math.min(clampedMaxHeight, size.height),
          bytes: jpeg.byteLength,
        };
      }
    }
    const probe = image.toJPEG(36);
    const scale = Math.min(0.75, Math.sqrt(clampedMaxBytes / Math.max(1, probe.byteLength)) * 0.9);
    const nextWidth = Math.max(1, Math.floor(size.width * scale));
    if (nextWidth >= size.width) break;
    image = image.resize({ width: nextWidth });
  }
  return null;
}

export interface ThumbnailCaptureResult {
  image: ThumbnailImageLike;
  displayId?: string;
  displayCount?: number;
}

export interface RemoteDesktopThumbnailDeps {
  readSettings(): {
    remoteControlEnabled: boolean;
    remoteDesktopEnabled: boolean;
    revokedControllers: readonly string[];
  };
  isPrivacyCovered(): boolean;
  readLockState(): Promise<'locked' | 'unlocked' | 'unavailable'>;
  readScreenPermission(): Promise<'granted' | 'missing' | 'notRequired' | 'unknown'>;
  readAttention?(): RemoteDesktopThumbnailAttention | undefined;
  captureDisplay(
    displayId: string | undefined,
    maxWidth: number,
    screen?: RemoteDesktopThumbnailScreenTarget,
  ): Promise<ThumbnailCaptureResult | null>;
  now?: () => number;
}

/**
 * Host-side handler for `device-link:remote-desktop:thumbnail:v1`.
 *
 * Fail-closed guarantees:
 *  - Checks authorization, remoteDesktopEnabled, privacy/away cover, sensitive input-handoff,
 *    OS lock state (only explicit 'unlocked' passes), and screen recording permission
 *    (only explicit 'granted' / 'notRequired' passes) BEFORE capturing any pixels.
 *  - Re-checks ALL of those guards AFTER async capture to close TOCTOU windows so zero pixels
 *    leak if the host locks, enables privacy cover, revokes permission, or enters sensitive
 *    handoff mid-capture.
 *  - Coalesces concurrent same-parameter captures to avoid redundant host CPU spikes.
 */
export function createRemoteDesktopThumbnailHandler(deps: RemoteDesktopThumbnailDeps) {
  const inFlight = new Map<string, Promise<RemoteDesktopThumbnailResponse>>();
  const now = deps.now ?? Date.now;

  const isoNow = () => new Date(now()).toISOString();

  const checkBlocked = async (
    attention: RemoteDesktopThumbnailAttention | undefined,
  ): Promise<RemoteDesktopThumbnailResponse | null> => {
    const settings = deps.readSettings();
    if (!settings.remoteDesktopEnabled) {
      return {
        version: 1,
        status: 'disabled',
        capturedAt: isoNow(),
        ...(attention ? { attention } : {}),
      };
    }
    if (deps.isPrivacyCovered()) {
      return {
        version: 1,
        status: 'privacy-covered',
        capturedAt: isoNow(),
        ...(attention ? { attention } : {}),
      };
    }
    let lockState: 'locked' | 'unlocked' | 'unavailable';
    try {
      lockState = await deps.readLockState();
    } catch {
      lockState = 'unavailable';
    }
    if (lockState === 'locked') {
      return {
        version: 1,
        status: 'locked',
        capturedAt: isoNow(),
        ...(attention ? { attention } : {}),
      };
    }
    if (lockState !== 'unlocked') {
      return {
        version: 1,
        status: 'unavailable',
        capturedAt: isoNow(),
        ...(attention ? { attention } : {}),
      };
    }
    let permission: 'granted' | 'missing' | 'notRequired' | 'unknown';
    try {
      permission = await deps.readScreenPermission();
    } catch {
      permission = 'unknown';
    }
    if (permission === 'missing') {
      return {
        version: 1,
        status: 'permission-required',
        capturedAt: isoNow(),
        ...(attention ? { attention } : {}),
      };
    }
    if (permission !== 'granted' && permission !== 'notRequired') {
      return {
        version: 1,
        status: 'unavailable',
        capturedAt: isoNow(),
        ...(attention ? { attention } : {}),
      };
    }
    if (attention?.activeHandoffPassword) {
      return {
        version: 1,
        status: 'sensitive-handoff',
        capturedAt: isoNow(),
        ...(attention ? { attention } : {}),
      };
    }
    return null;
  };

  return async function handleRemoteDesktopThumbnail(
    peer: string,
    rawRequest: unknown,
  ): Promise<RemoteDesktopThumbnailResponse> {
    const request = parseRemoteDesktopThumbnailRequest(rawRequest);
    const settings = deps.readSettings();
    if (!settings.remoteControlEnabled || settings.revokedControllers.includes(peer)) {
      throw new Error('DESKTOP_UNAVAILABLE');
    }

    const attention = deps.readAttention?.();
    const blockedBefore = await checkBlocked(attention);
    if (blockedBefore) return blockedBefore;

    const screenKey = request.screen
      ? `screen:${request.screen.plugin}:${request.screen.id}:${request.screen.pluginIdentity ?? ''}`
      : `display:${request.displayId ?? ''}`;
    const key = `${screenKey}:${request.maxWidth}`;
    const existing = inFlight.get(key);
    if (existing) return existing;

    const task = (async (): Promise<RemoteDesktopThumbnailResponse> => {
      const captured = await deps.captureDisplay(request.displayId, request.maxWidth, request.screen);
      // Re-verify privacy/lock/enablement/permission/sensitive-handoff after async capture
      // before emitting any pixels.
      const latestAttention = deps.readAttention?.() ?? attention;
      const blockedAfter = await checkBlocked(latestAttention);
      if (blockedAfter) return blockedAfter;

      if (!captured) {
        return {
          version: 1,
          status: 'unavailable',
          capturedAt: isoNow(),
          ...(latestAttention ? { attention: latestAttention } : {}),
        };
      }

      const encoded = encodeThumbnailImage(
        captured.image,
        request.maxWidth,
        REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES,
      );
      if (!encoded) {
        return {
          version: 1,
          status: 'unavailable',
          capturedAt: isoNow(),
          ...(latestAttention ? { attention: latestAttention } : {}),
        };
      }

      return {
        version: 1,
        status: 'ok',
        format: 'jpeg',
        dataBase64: encoded.dataBase64,
        width: encoded.width,
        height: encoded.height,
        capturedAt: isoNow(),
        ...(captured.displayId ? { displayId: captured.displayId } : {}),
        ...(captured.displayCount !== undefined ? { displayCount: captured.displayCount } : {}),
        ...(latestAttention ? { attention: latestAttention } : {}),
      };
    })().finally(() => {
      if (inFlight.get(key) === task) inFlight.delete(key);
    });

    inFlight.set(key, task);
    return task;
  };
}
