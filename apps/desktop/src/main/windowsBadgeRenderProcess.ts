import { createCanvas } from '@napi-rs/canvas';

import {
  parseWindowsBadgeRenderRequest,
  type WindowsBadgeRenderResponse,
} from './windowsBadgeRenderProtocol.js';

const BADGE_COLORS = { background: '#D91F37', foreground: '#FFFFFF' } as const;
const BADGE_CONTENT_SCALE = 0.8;

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;

export function renderWindowsBadgePng(label: string, scaleFactor: number): Buffer {
  const size = Math.round(16 * scaleFactor);
  const canvas = createCanvas(size, size);
  const ctx = canvas.getContext('2d');
  ctx.scale(size / 16, size / 16);
  ctx.translate(8, 8);
  ctx.scale(BADGE_CONTENT_SCALE, BADGE_CONTENT_SCALE);
  ctx.translate(-8, -8);
  ctx.fillStyle = BADGE_COLORS.background;
  ctx.beginPath();
  ctx.roundRect(0.5, 0.5, 15, 15, label.length === 1 ? 7.5 : 5);
  ctx.fill();
  const fontSize = label.length === 1 ? 12 : label.length === 2 ? 10 : 8;
  ctx.font = `bold ${fontSize}px "Segoe UI", sans-serif`;
  ctx.fillStyle = BADGE_COLORS.foreground;
  ctx.textAlign = 'center';
  const metrics = ctx.measureText(label);
  const baseline = 8 + (metrics.actualBoundingBoxAscent - metrics.actualBoundingBoxDescent) / 2;
  ctx.fillText(label, 8, baseline, 13);
  return canvas.toBuffer('image/png');
}

export function handleWindowsBadgeRenderMessage(value: unknown): WindowsBadgeRenderResponse | null {
  const request = parseWindowsBadgeRenderRequest(value);
  if (!request) return null;
  try {
    return {
      kind: 'result',
      id: request.id,
      ok: true,
      pngs: request.scaleFactors.map(
        (scaleFactor) => new Uint8Array(renderWindowsBadgePng(request.label, scaleFactor)),
      ),
    };
  } catch (error) {
    return {
      kind: 'result',
      id: request.id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

if (parentPort) {
  parentPort.on('message', (event) => {
    const response = handleWindowsBadgeRenderMessage(event.data);
    if (response) parentPort.postMessage(response);
  });
}
