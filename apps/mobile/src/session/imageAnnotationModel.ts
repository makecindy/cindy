import {
  ANNOTATION_CANVAS_SCRIPT,
  INTERRUPTED_STROKE_DISCARD_SCREEN_PX,
  annotationStrokeToSvgPath,
  annotationStrokeWidth,
  annotationOutlineWidth,
  normalizeAnnotationPoint as normalizeSharedAnnotationPoint,
  shouldAppendAnnotationPoint,
  type AnnotationStroke,
} from '@cindy/maker-shared/image-annotation';
import { MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE } from '@/session/mobileImagePreprocess';

export {
  ANNOTATION_OUTLINE_COLOR,
  ANNOTATION_OUTLINE_WIDTH_RATIO,
  ANNOTATION_STROKE_COLOR,
  MIN_POINT_DISTANCE_RATIO,
} from '@cindy/maker-shared/image-annotation';
export {
  annotationOutlineWidth,
  annotationStrokeToSvgPath,
  annotationStrokeWidth,
  shouldAppendAnnotationPoint,
};
export type { AnnotationStroke };

export const ANNOTATION_MAX_BURN_DIMENSION = 4096;

export interface AnnotationDisplayRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export function annotationBaseRect(
  containerWidth: number,
  containerHeight: number,
  naturalWidth: number,
  naturalHeight: number,
): AnnotationDisplayRect | null {
  if (containerWidth <= 0 || containerHeight <= 0 || naturalWidth <= 0 || naturalHeight <= 0) {
    return null;
  }
  const scale = Math.min(containerWidth / naturalWidth, containerHeight / naturalHeight);
  const width = naturalWidth * scale;
  const height = naturalHeight * scale;
  return {
    left: (containerWidth - width) / 2,
    top: (containerHeight - height) / 2,
    width,
    height,
  };
}

export function annotationDisplayRect(
  base: AnnotationDisplayRect,
  containerWidth: number,
  containerHeight: number,
  translateX: number,
  translateY: number,
  scale: number,
): AnnotationDisplayRect {
  const width = base.width * scale;
  const height = base.height * scale;
  return {
    left: containerWidth / 2 + translateX - width / 2,
    top: containerHeight / 2 + translateY - height / 2,
    width,
    height,
  };
}

export function normalizeAnnotationPoint(
  pointX: number,
  pointY: number,
  rect: AnnotationDisplayRect,
): { x: number; y: number } | null {
  return normalizeSharedAnnotationPoint(pointX, pointY, rect);
}

export const ANNOTATION_MIN_POINT_SCREEN_PX = 1.5;

export function annotationMinPointDistanceForRect(
  rect: Pick<AnnotationDisplayRect, 'width' | 'height'>,
  screenPx = ANNOTATION_MIN_POINT_SCREEN_PX,
): number | undefined {
  const longEdge = Math.max(rect.width, rect.height);
  if (!(longEdge > 0) || !Number.isFinite(longEdge)) return undefined;
  return screenPx / longEdge;
}

export const ANNOTATION_MULTI_TOUCH_DISCARD_SCREEN_PX = INTERRUPTED_STROKE_DISCARD_SCREEN_PX;

export function shouldDiscardInterruptedStroke(
  gestureSucceeded: boolean,
  screenPathLength: number,
): boolean {
  return !gestureSucceeded && screenPathLength < ANNOTATION_MULTI_TOUCH_DISCARD_SCREEN_PX;
}

export function annotationStrokesEqual(
  a: readonly AnnotationStroke[],
  b: readonly AnnotationStroke[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function annotationBurnCanvasSize(
  naturalWidth: number,
  naturalHeight: number,
): { width: number; height: number } {
  const cap = Math.min(1, ANNOTATION_MAX_BURN_DIMENSION / Math.max(naturalWidth, naturalHeight));
  return {
    width: Math.max(1, Math.round(naturalWidth * cap)),
    height: Math.max(1, Math.round(naturalHeight * cap)),
  };
}

export interface AnnotationBurnInRequest {
  id: string;
  base64: string;
  mimeType: string;
  strokes: readonly AnnotationStroke[];
  strokeSpace?: { width: number; height: number };
}

export type AnnotationBurnInResponse =
  | { id: string; ok: true; base64: string; mimeType: string; width: number; height: number }
  | { id: string; ok: false; error: string }
  | { ready: true };

export function parseAnnotationBurnInMessage(raw: string): AnnotationBurnInResponse | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const msg = parsed as Record<string, unknown>;
    if (msg.ready === true) return { ready: true };
    if (typeof msg.id !== 'string') return null;
    if (msg.ok === true) {
      if (typeof msg.base64 !== 'string' || typeof msg.mimeType !== 'string') return null;
      return {
        id: msg.id,
        ok: true,
        base64: msg.base64,
        mimeType: msg.mimeType,
        width: typeof msg.width === 'number' ? msg.width : 0,
        height: typeof msg.height === 'number' ? msg.height : 0,
      };
    }
    if (msg.ok === false) {
      return { id: msg.id, ok: false, error: typeof msg.error === 'string' ? msg.error : 'unknown' };
    }
    return null;
  } catch {
    return null;
  }
}

export function buildAnnotationBurnInInvocation(request: AnnotationBurnInRequest): string {
  return `window.__xdtBurnIn(${JSON.stringify(request)}); true;`;
}

export function buildAnnotationBurnInHtml(): string {
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head><body>
<script>
${ANNOTATION_CANVAS_SCRIPT}
</script>
<script>
(function () {
  'use strict';
  var MAX_DIMENSION = ${ANNOTATION_MAX_BURN_DIMENSION};

  function post(msg) {
    window.ReactNativeWebView.postMessage(JSON.stringify(msg));
  }

  function drawStrokes(ctx, request, width, height) {
    var space = request.strokeSpace;
    if (space && space.width > 0 && space.height > 0 && (space.width !== width || space.height !== height)) {
      // 源图已预缩:在未预缩的逻辑空间内重放(线宽按逻辑尺寸计算),再等比缩到实际 canvas。
      ctx.save();
      ctx.scale(width / space.width, height / space.height);
      cindyDrawAnnotationStrokes(ctx, request.strokes, space.width, space.height);
      ctx.restore();
    } else {
      cindyDrawAnnotationStrokes(ctx, request.strokes, width, height);
    }
  }

  window.__xdtBurnIn = function (request) {
    try {
      var img = new Image();
      img.onload = function () {
        try {
          var naturalWidth = img.naturalWidth || img.width;
          var naturalHeight = img.naturalHeight || img.height;
          if (!naturalWidth || !naturalHeight) {
            post({ id: request.id, ok: false, error: 'image has no dimensions' });
            return;
          }
          var cap = Math.min(1, MAX_DIMENSION / Math.max(naturalWidth, naturalHeight));
          var width = Math.max(1, Math.round(naturalWidth * cap));
          var height = Math.max(1, Math.round(naturalHeight * cap));
          var canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          var ctx = canvas.getContext('2d');
          if (!ctx) {
            post({ id: request.id, ok: false, error: 'canvas unavailable' });
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          drawStrokes(ctx, request, width, height);
          var outMime = request.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
          var dataUrl = canvas.toDataURL(outMime, 0.92);
          var comma = dataUrl.indexOf(',');
          if (comma < 0) {
            post({ id: request.id, ok: false, error: 'encode failed' });
            return;
          }
          post({
            id: request.id,
            ok: true,
            base64: dataUrl.slice(comma + 1),
            mimeType: outMime,
            width: width,
            height: height,
          });
        } catch (err) {
          post({ id: request.id, ok: false, error: String(err) });
        }
      };
      img.onerror = function () {
        post({ id: request.id, ok: false, error: 'image decode failed' });
      };
      img.src = 'data:' + request.mimeType + ';base64,' + request.base64;
    } catch (err) {
      post({ id: request.id, ok: false, error: String(err) });
    }
  };

  post({ ready: true });
})();
</script>
</body></html>`;
}

export function annotationBurnedFileName(mimeType: string, nowMs: number): string {
  const ext = mimeType === 'image/jpeg' ? 'jpg' : 'png';
  return `annotated-${nowMs}.${ext}`;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function decodeBase64Head(base64: string, byteCount: number): Uint8Array {
  const charCount = Math.ceil(byteCount / 3) * 4;
  const clean = base64.slice(0, charCount).replace(/[^A-Za-z0-9+/]/g, '');
  const out = new Uint8Array(byteCount);
  let outIndex = 0;
  for (let i = 0; i + 3 < clean.length + 1 && outIndex < byteCount; i += 4) {
    const e1 = BASE64_CHARS.indexOf(clean.charAt(i));
    const e2 = BASE64_CHARS.indexOf(clean.charAt(i + 1));
    const e3 = BASE64_CHARS.indexOf(clean.charAt(i + 2));
    const e4 = BASE64_CHARS.indexOf(clean.charAt(i + 3));
    if (e1 < 0 || e2 < 0) break;
    out[outIndex++] = (e1 << 2) | (e2 >> 4);
    if (e3 >= 0 && outIndex < byteCount) out[outIndex++] = ((e2 & 15) << 4) | (e3 >> 2);
    if (e4 >= 0 && outIndex < byteCount) out[outIndex++] = ((e3 & 3) << 6) | e4;
  }
  return out.slice(0, outIndex);
}

export function sniffImageMimeFromBase64(base64: string): string | null {
  const b = decodeBase64Head(base64, 12);
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    return 'image/png';
  }
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) {
    return 'image/jpeg';
  }
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) {
    return 'image/gif';
  }
  if (
    b.length >= 12
    && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46
    && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) {
    return 'image/webp';
  }
  return null;
}

export function isDirectSendableImageMime(mimeType: string): boolean {
  const lower = mimeType.toLowerCase();
  return lower === 'image/png' || lower === 'image/jpeg' || lower === 'image/gif' || lower === 'image/webp';
}

export function imageMimeForUriFallback(uri: string): string {
  const clean = (uri.split(/[?#]/)[0] ?? uri).toLowerCase();
  if (clean.endsWith('.png')) return 'image/png';
  if (clean.endsWith('.jpg') || clean.endsWith('.jpeg')) return 'image/jpeg';
  if (clean.endsWith('.webp')) return 'image/webp';
  if (clean.endsWith('.gif')) return 'image/gif';
  if (clean.endsWith('.bmp')) return 'image/bmp';
  if (clean.endsWith('.heic')) return 'image/heic';
  if (clean.endsWith('.heif')) return 'image/heif';
  if (clean.endsWith('.avif')) return 'image/avif';
  if (clean.endsWith('.svg')) return 'image/svg+xml';
  return 'application/octet-stream';
}

export function canAnnotateImageMime(mimeType: string | undefined): boolean {
  if (!mimeType) return true;
  const lower = mimeType.toLowerCase();
  if (!lower.startsWith('image/')) return false;
  return lower !== 'image/gif' && lower !== 'image/svg+xml';
}

const ANDROID_WEBVIEW_UNDECODABLE_MIMES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
  'image/avif',
]);
export const ANDROID_TRANSCODE_JPEG_QUALITY = 0.92;
const MANIPULATOR_PRESCALE_MIMES = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  ...ANDROID_WEBVIEW_UNDECODABLE_MIMES,
]);

export interface AnnotationBurnSourcePlan {
  resize: { width: number } | { height: number } | null;
  format: 'jpeg' | 'png';
  compress: number;
  strokeSpace: { width: number; height: number } | null;
}

export function planAnnotationBurnSource(input: {
  mimeType: string;
  platformOS: string;
  naturalWidth?: number | null;
  naturalHeight?: number | null;
}): AnnotationBurnSourcePlan | null {
  const mime = input.mimeType.trim().toLowerCase();
  if (!MANIPULATOR_PRESCALE_MIMES.has(mime)) return null;
  const width = positiveDimension(input.naturalWidth);
  const height = positiveDimension(input.naturalHeight);
  const transcode = input.platformOS === 'android' && ANDROID_WEBVIEW_UNDECODABLE_MIMES.has(mime);
  const prescale = width > 0 && height > 0 && Math.max(width, height) > MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE;
  if (!transcode && !prescale) return null;
  const transcodeToJpeg = transcode && mime !== 'image/avif';
  return {
    resize: prescale
      ? (width >= height ? { width: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE } : { height: MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE })
      : null,
    format: mime === 'image/jpeg' || transcodeToJpeg ? 'jpeg' : 'png',
    compress: transcodeToJpeg ? ANDROID_TRANSCODE_JPEG_QUALITY : 1,
    strokeSpace: prescale ? annotationBurnCanvasSize(width, height) : null,
  };
}

export function isAnnotationBurnSourceResultUsable(
  plan: AnnotationBurnSourcePlan,
  result: { width: number; height: number },
  hint: { width?: number | null; height?: number | null },
): boolean {
  if (!(result.width > 0) || !(result.height > 0)) return false;
  if (!plan.resize) return true;
  if (Math.max(result.width, result.height) > MOBILE_IMAGE_UPLOAD_MAX_LONG_EDGE) return false;
  const hintWidth = positiveDimension(hint.width);
  const hintHeight = positiveDimension(hint.height);
  if (!hintWidth || !hintHeight) return false;
  const expected = hintWidth / hintHeight;
  const actual = result.width / result.height;
  return Math.abs(actual - expected) / expected <= 0.02;
}

function positiveDimension(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.round(value) : 0;
}
