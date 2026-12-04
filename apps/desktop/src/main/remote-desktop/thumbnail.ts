import {
  REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES,
  REMOTE_DESKTOP_THUMBNAIL_MAX_HEIGHT,
  REMOTE_DESKTOP_THUMBNAIL_MAX_WIDTH,
  parseRemoteDesktopThumbnailRequest,
  type RemoteDesktopThumbnailAttention,
  type RemoteDesktopThumbnailResponse,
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
  /** Optional lease/frame generation associated with the captured image. */
  captureEpoch?: string | number;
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
  /**
   * Optional synchronous epoch/generation reader for the current capture source
   * (e.g. OS session transition and sensitive-handoff epoch). If the epoch changes between
   * capture and delivery, the captured pixels are discarded.
   */
  readCaptureEpoch?(): string | number | null;
  captureDisplay(
    displayId: string | undefined,
    maxWidth: number,
  ): Promise<ThumbnailCaptureResult | null>;
  now?: () => number;
}

interface InFlightResult {
  response: RemoteDesktopThumbnailResponse;
  captureEpoch: string | number | null;
}

const thumbnailSendAuthorizers = new WeakMap<object, () => boolean>();

/**
 * Transport-layer send gate for thumbnail pixel replies.
 *
 * Fail-closed: non-`ok` status responses (zero pixels) are always allowed; `ok` pixel
 * payloads MUST carry a live registered authorizer whose synchronous check (control
 * authorization, remote desktop enablement, privacy/away cover, sensitive handoff,
 * OS lock / capture epoch) still passes at the exact wire-write moment.
 */
export function authorizeRemoteDesktopThumbnailSend(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const status = (result as { status?: unknown }).status;
  if (status !== 'ok') return true;
  const authorizer = thumbnailSendAuthorizers.get(result);
  if (!authorizer) return false;
  try {
    return authorizer() === true;
  } catch {
    return false;
  }
}

/**
 * Host-side handler for `device-link:remote-desktop:thumbnail:v1`.
 *
 * Fail-closed guarantees:
 *  - Checks authorization, remoteDesktopEnabled, privacy/away cover, sensitive input-handoff,
 *    OS lock state (only explicit 'unlocked' passes), and screen recording permission
 *    (only explicit 'granted' / 'notRequired' passes) BEFORE capturing any pixels.
 *  - Re-checks ALL of those guards AFTER async capture AND synchronously AFTER the final
 *    async probe (with zero awaits remaining before return) to close TOCTOU windows so zero
 *    pixels leak if privacy cover, sensitive handoff, control authorization, or lease/frame
 *    epoch changes while awaiting lock/permission probes.
 *  - Coalesces concurrent same-parameter captures while still verifying each caller's live
 *    authorization and privacy state right before returning pixels.
 */
export function createRemoteDesktopThumbnailHandler(deps: RemoteDesktopThumbnailDeps) {
  const inFlight = new Map<string, Promise<InFlightResult>>();
  const now = deps.now ?? Date.now;

  const isoNow = () => new Date(now()).toISOString();

  const makeBlocked = (
    status: Exclude<RemoteDesktopThumbnailResponse['status'], 'ok'>,
    attention: RemoteDesktopThumbnailAttention | undefined,
  ): RemoteDesktopThumbnailResponse => ({
    version: 1,
    status,
    capturedAt: isoNow(),
    ...(attention ? { attention } : {}),
  });

  const checkSyncGuards = (
    peer: string,
    expectedEpoch?: string | number | null,
  ): {
    blocked: RemoteDesktopThumbnailResponse | null;
    attention: RemoteDesktopThumbnailAttention | undefined;
  } => {
    const settings = deps.readSettings();
    if (!settings.remoteControlEnabled || settings.revokedControllers.includes(peer)) {
      throw new Error('DESKTOP_UNAVAILABLE');
    }
    const attention = deps.readAttention?.();
    if (!settings.remoteDesktopEnabled) {
      return { blocked: makeBlocked('disabled', attention), attention };
    }
    if (deps.isPrivacyCovered()) {
      return { blocked: makeBlocked('privacy-covered', attention), attention };
    }
    if (attention?.activeHandoffPassword) {
      return { blocked: makeBlocked('sensitive-handoff', attention), attention };
    }
    if (expectedEpoch !== undefined && deps.readCaptureEpoch) {
      const currentEpoch = deps.readCaptureEpoch();
      if (currentEpoch === null || currentEpoch !== expectedEpoch) {
        return { blocked: makeBlocked('unavailable', attention), attention };
      }
    }
    return { blocked: null, attention };
  };

  const checkBlocked = async (
    peer: string,
    expectedEpoch?: string | number | null,
  ): Promise<{
    blocked: RemoteDesktopThumbnailResponse | null;
    attention: RemoteDesktopThumbnailAttention | undefined;
  }> => {
    // Fast-fail synchronously before any async probes.
    const settings = deps.readSettings();
    if (!settings.remoteControlEnabled || settings.revokedControllers.includes(peer)) {
      throw new Error('DESKTOP_UNAVAILABLE');
    }
    const initialAttention = deps.readAttention?.();
    if (!settings.remoteDesktopEnabled) {
      return { blocked: makeBlocked('disabled', initialAttention), attention: initialAttention };
    }
    if (deps.isPrivacyCovered()) {
      return {
        blocked: makeBlocked('privacy-covered', initialAttention),
        attention: initialAttention,
      };
    }

    let lockState: 'locked' | 'unlocked' | 'unavailable';
    try {
      lockState = await deps.readLockState();
    } catch {
      lockState = 'unavailable';
    }
    if (lockState === 'locked') {
      const latest = deps.readAttention?.() ?? initialAttention;
      return { blocked: makeBlocked('locked', latest), attention: latest };
    }
    if (lockState !== 'unlocked') {
      const latest = deps.readAttention?.() ?? initialAttention;
      return { blocked: makeBlocked('unavailable', latest), attention: latest };
    }

    let permission: 'granted' | 'missing' | 'notRequired' | 'unknown';
    try {
      permission = await deps.readScreenPermission();
    } catch {
      permission = 'unknown';
    }
    if (permission === 'missing') {
      const latest = deps.readAttention?.() ?? initialAttention;
      return { blocked: makeBlocked('permission-required', latest), attention: latest };
    }
    if (permission !== 'granted' && permission !== 'notRequired') {
      const latest = deps.readAttention?.() ?? initialAttention;
      return { blocked: makeBlocked('unavailable', latest), attention: latest };
    }

    // Final synchronous guard AFTER all async probes (lock + permission): zero awaits
    // remain between this check and returning pixels, so toggling privacy cover,
    // sensitive handoff, control authorization, or session epoch during async probes
    // immediately discards any captured pixels.
    return checkSyncGuards(peer, expectedEpoch);
  };

  return async function handleRemoteDesktopThumbnail(
    peer: string,
    rawRequest: unknown,
  ): Promise<RemoteDesktopThumbnailResponse> {
    const request = parseRemoteDesktopThumbnailRequest(rawRequest);
    const before = await checkBlocked(peer);
    if (before.blocked) return before.blocked;

    const epochBefore = deps.readCaptureEpoch ? deps.readCaptureEpoch() : undefined;
    if (deps.readCaptureEpoch && epochBefore === null) {
      return makeBlocked('unavailable', before.attention);
    }

    const key = `display:${request.displayId ?? ''}:${request.maxWidth}:${epochBefore ?? ''}`;
    let task = inFlight.get(key);
    if (!task) {
      const created: Promise<InFlightResult> = (async (): Promise<InFlightResult> => {
        const captured = await deps.captureDisplay(request.displayId, request.maxWidth);
        const expectedEpoch =
          captured?.captureEpoch !== undefined ? captured.captureEpoch : epochBefore;
        // Re-verify lock, permission, privacy cover, sensitive handoff, authorization,
        // and capture epoch after async capture before emitting any pixels.
        const after = await checkBlocked(peer, expectedEpoch);
        if (after.blocked) {
          return { response: after.blocked, captureEpoch: expectedEpoch ?? null };
        }

        if (!captured) {
          return {
            response: makeBlocked('unavailable', after.attention),
            captureEpoch: expectedEpoch ?? null,
          };
        }

        const encoded = encodeThumbnailImage(
          captured.image,
          request.maxWidth,
          REMOTE_DESKTOP_THUMBNAIL_MAX_BYTES,
        );
        if (!encoded) {
          return {
            response: makeBlocked('unavailable', after.attention),
            captureEpoch: expectedEpoch ?? null,
          };
        }

        // Synchronous check immediately prior to building the pixel response.
        const finalGuard = checkSyncGuards(peer, expectedEpoch);
        if (finalGuard.blocked) {
          return { response: finalGuard.blocked, captureEpoch: expectedEpoch ?? null };
        }

        return {
          captureEpoch: expectedEpoch ?? null,
          response: {
            version: 1,
            status: 'ok',
            format: 'jpeg',
            dataBase64: encoded.dataBase64,
            width: encoded.width,
            height: encoded.height,
            capturedAt: isoNow(),
            ...(captured.displayId ? { displayId: captured.displayId } : {}),
            ...(captured.displayCount !== undefined ? { displayCount: captured.displayCount } : {}),
            ...(finalGuard.attention ? { attention: finalGuard.attention } : {}),
          },
        };
      })().finally(() => {
        if (inFlight.get(key) === created) inFlight.delete(key);
      });
      inFlight.set(key, created);
      task = created;
    }

    const settled = await task;
    // Per-caller final synchronous authorization & privacy check (also protects peers
    // that joined a coalesced in-flight capture).
    const expectedEpoch =
      settled.response.status === 'ok' && deps.readCaptureEpoch ? settled.captureEpoch : undefined;
    const callerGuard = checkSyncGuards(peer, expectedEpoch);
    if (callerGuard.blocked) return callerGuard.blocked;
    if (settled.response.status === 'ok') {
      const authorizedResponse: RemoteDesktopThumbnailResponse = { ...settled.response };
      thumbnailSendAuthorizers.set(authorizedResponse, () => {
        try {
          return checkSyncGuards(peer, expectedEpoch).blocked === null;
        } catch {
          return false;
        }
      });
      return authorizedResponse;
    }
    return settled.response;
  };
}
