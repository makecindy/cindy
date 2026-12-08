import type { LineTimestampParser } from './mainLogReader';
import { redact } from './redact';
import type { ParsedRecord } from './types';

export interface ParseAgentLogOptions {
  fromFileStart: boolean;
  homeDir?: string;
}

export const parseNdjsonTimestamp: LineTimestampParser = (line) => {
  const trimmed = line.trim();
  if (!trimmed) return null;
  try {
    const raw: unknown = JSON.parse(trimmed);
    if (!raw || typeof raw !== 'object') return null;
    const ts = (raw as Record<string, unknown>).ts;
    return typeof ts === 'number' && Number.isFinite(ts) ? ts : null;
  } catch {
    return null;
  }
};

export interface ParseAgentLogResult {
  records: ParsedRecord[];
  linesScanned: number;
  droppedBySource: number;
}

const PROXY_SCOPE_ROOTS: readonly string[] = ['cc-proxy', 'codex-proxy'];

function isProxyScope(scope: string): boolean {
  return PROXY_SCOPE_ROOTS.some(
    (root) => scope === root || scope.startsWith(`${root}/`) || scope.startsWith(`${root}:`),
  );
}

const ALLOWED_LEVELS: readonly string[] = ['info', 'warn', 'error', 'fatal'];

const MAX_MARKER_CHARS = 80;

const PROXY_FIELDS: ReadonlyArray<{ key: string; pattern: RegExp }> = [
  { key: 'reqId', pattern: /\breqId\s*:\s*(?:'([A-Za-z0-9_-]{1,64})'|([A-Za-z0-9_-]{1,64})(?=\s*(?:[,}\r\n]|$)))/ },
  { key: 'method', pattern: /\bmethod\s*:\s*(?:'(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)'|(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)(?=\s*(?:[,}\r\n]|$)))/ },
  { key: 'status', pattern: /\bstatus\s*:\s*(\d{3})(?=\s*(?:[,}\r\n]|$))/ },
  { key: 'bytes', pattern: /\bbytes\s*:\s*(\d{1,12})(?=\s*(?:[,}\r\n]|$))/ },
  { key: 'elapsedMs', pattern: /\belapsedMs\s*:\s*(\d{1,12})(?=\s*(?:[,}\r\n]|$))/ },
  { key: 'errorType', pattern: /\berrorType\s*:\s*(?:'([A-Za-z0-9_.-]{1,64})'|([A-Za-z0-9_.-]{1,64})(?=\s*(?:[,}\r\n]|$)))/ },
  { key: 'upstreamBase', pattern: /\bupstreamBase\s*:\s*(?:'([A-Za-z0-9_.:/-]{1,120})'|([A-Za-z0-9_.:/-]{1,120})(?=\s*(?:[,}\r\n]|$)))/ },
  { key: 'attempt', pattern: /\battempt\s*:\s*(\d{1,4})(?=\s*(?:[,}\r\n]|$))/ },
];

function rebuildProxyMsg(msg: string, homeDir?: string): string {
  const markerEnd = msg.search(/[\n{]/);
  const markerRaw = (markerEnd >= 0 ? msg.slice(0, markerEnd) : msg).trim();
  const marker = redact(markerRaw, homeDir).slice(0, MAX_MARKER_CHARS);
  const fields: string[] = [];
  for (const { key, pattern } of PROXY_FIELDS) {
    const m = pattern.exec(msg);
    const val = m?.[1] ?? m?.[2];
    if (val) fields.push(`${key}=${val}`);
  }
  return fields.length > 0 ? `${marker} ${fields.join(' ')}`.trim() : marker;
}

export function parseAgentLogText(
  text: string,
  options: ParseAgentLogOptions,
): ParseAgentLogResult {
  const records: ParsedRecord[] = [];
  let linesScanned = 0;
  let droppedBySource = 0;

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    if (i === 0 && !options.fromFileStart) continue;
    const line = lines[i].trim();
    if (!line) continue;
    linesScanned += 1;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const rec = raw as Record<string, unknown>;

    const source = typeof rec.source === 'string' ? rec.source : '';
    const scope = typeof rec.scope === 'string' ? rec.scope : '';
    if (source !== 'proxy' || !isProxyScope(scope)) {
      droppedBySource += 1;
      continue;
    }
    const level = typeof rec.level === 'string' ? rec.level : 'debug';
    if (!ALLOWED_LEVELS.includes(level)) {
      droppedBySource += 1;
      continue;
    }
    const tsMs = typeof rec.ts === 'number' && Number.isFinite(rec.ts) ? rec.ts : Number.NaN;
    if (!Number.isFinite(tsMs)) continue;
    const msg = typeof rec.msg === 'string' ? rec.msg : '';

    records.push({
      ts: localIsoWithOffset(tsMs),
      tsMs,
      level,
      src: 'proxy',
      scope,
      msg: rebuildProxyMsg(msg, options.homeDir),
    });
  }

  return { records, linesScanned, droppedBySource };
}

function localIsoWithOffset(tsMs: number): string {
  const d = new Date(tsMs);
  const pad = (n: number, w = 2): string => String(n).padStart(w, '0');
  const tzMin = -d.getTimezoneOffset();
  const sign = tzMin >= 0 ? '+' : '-';
  const abs = Math.abs(tzMin);
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}` +
    `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
  );
}

export const __testing = {
  PROXY_SCOPE_ROOTS,
  ALLOWED_LEVELS,
  PROXY_FIELDS,
  MAX_MARKER_CHARS,
  isProxyScope,
  rebuildProxyMsg,
  parseNdjsonTimestamp,
  localIsoWithOffset,
};
