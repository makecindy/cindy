export const WINDOWS_BADGE_MAX_SCALE_FACTOR = 8;
export const WINDOWS_BADGE_MAX_SCALES_PER_REQUEST = 8;
export const WINDOWS_BADGE_MAX_PNG_BYTES = 256 * 1024;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;
const BADGE_LABEL_PATTERN = /^(?:[1-9][0-9]?|99\+)$/;

export interface WindowsBadgeRenderRequest {
  kind: 'render';
  id: string;
  label: string;
  scaleFactors: number[];
}

export type WindowsBadgeRenderResponse =
  | { kind: 'result'; id: string; ok: true; pngs: Uint8Array[] }
  | { kind: 'result'; id: string; ok: false; error: string };

export function windowsBadgeLabel(count: number): string {
  return count > 99 ? '99+' : String(count);
}

export function isWindowsBadgeScaleFactor(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= 1 &&
    value <= WINDOWS_BADGE_MAX_SCALE_FACTOR
  );
}

export function parseWindowsBadgeRenderRequest(value: unknown): WindowsBadgeRenderRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const request = value as Partial<WindowsBadgeRenderRequest>;
  if (
    request.kind !== 'render' ||
    typeof request.id !== 'string' ||
    request.id.length === 0 ||
    typeof request.label !== 'string' ||
    !BADGE_LABEL_PATTERN.test(request.label) ||
    !Array.isArray(request.scaleFactors) ||
    request.scaleFactors.length === 0 ||
    request.scaleFactors.length > WINDOWS_BADGE_MAX_SCALES_PER_REQUEST ||
    !request.scaleFactors.every(isWindowsBadgeScaleFactor)
  ) {
    return null;
  }
  return {
    kind: 'render',
    id: request.id,
    label: request.label,
    scaleFactors: [...request.scaleFactors],
  };
}

export function isWindowsBadgePng(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array &&
    value.byteLength > PNG_SIGNATURE.length &&
    value.byteLength <= WINDOWS_BADGE_MAX_PNG_BYTES &&
    PNG_SIGNATURE.every((byte, index) => value[index] === byte)
  );
}

export function parseWindowsBadgeRenderResponse(
  value: unknown,
  expectedId: string,
  expectedCount: number,
): WindowsBadgeRenderResponse | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const response = value as Partial<WindowsBadgeRenderResponse>;
  if (response.kind !== 'result' || response.id !== expectedId) return null;
  if (response.ok === false) {
    return typeof response.error === 'string' && response.error.length > 0
      ? { kind: 'result', id: expectedId, ok: false, error: response.error.slice(0, 2_000) }
      : null;
  }
  if (response.ok !== true) return null;
  const pngs = (response as { pngs?: unknown }).pngs;
  if (!Array.isArray(pngs) || pngs.length !== expectedCount || !pngs.every(isWindowsBadgePng)) {
    return null;
  }
  return { kind: 'result', id: expectedId, ok: true, pngs };
}
