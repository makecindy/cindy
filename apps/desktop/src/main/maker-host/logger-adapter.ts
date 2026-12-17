import type { Logger } from '@cindy/maker-core';

import { createLogger, getLogLevel } from '../logger.js';

const BLOCK_WIDTH = 72;
const DASH = '─';
const CLOSING_LINE = DASH.repeat(BLOCK_WIDTH);

function formatValue(v: unknown): string {
  if (v === null) return 'null';
  if (v === undefined) return 'undefined';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Error) return v.stack ?? v.message;
  try {
    const json = JSON.stringify(v, null, 2);
    const lines = json.split('\n');
    if (lines.length === 1) return json;
    return lines.map((l, i) => i === 0 ? l : '    ' + l).join('\n');
  } catch {
    return String(v);
  }
}

function formatCtx(ctx: Record<string, unknown> | undefined): string {
  if (!ctx) return '';
  const keys = Object.keys(ctx);
  if (keys.length === 0) return '';
  const keyWidth = Math.max(...keys.map((k) => k.length));
  return '\n' + keys.map((k) => `  ${k.padEnd(keyWidth)} : ${formatValue(ctx[k])}`).join('\n');
}

function isDecorationOnly(msg: string): boolean {
  return /^[─\s=*-]+$/.test(msg);
}

function formatBlock(msg: string, ctx?: Record<string, unknown>): string {
  if (isDecorationOnly(msg)) return msg;
  return `${msg}${formatCtx(ctx)}\n${CLOSING_LINE}`;
}

function debugLevelEnabled(): boolean {
  const lvl = getLogLevel();
  return lvl === 'trace' || lvl === 'debug';
}

export function createMakerLogger(scope = 'maker'): Logger {
  const log = createLogger(scope);
  return {
    trace: (msg, ctx) => log.trace?.(formatBlock(msg, ctx)),
    debug: (msg, ctx) => log.debug(formatBlock(msg, ctx)),
    info: (msg, ctx) => log.info(formatBlock(msg, ctx)),
    warn: (msg, ctx) => log.warn(formatBlock(msg, ctx)),
    error: (msg, ctx) => log.error(formatBlock(msg, ctx)),
    fatal: (msg, ctx) => log.error(formatBlock(`[FATAL] ${msg}`, ctx)),
    child: (sub) => createMakerLogger(`${scope}/${sub}`),
    isDebugEnabled: debugLevelEnabled,
  } as Logger & { isDebugEnabled: () => boolean };
}

export const desktopMakerLogger = createMakerLogger('maker');
