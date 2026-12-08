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
  { key: 'reqId', pattern: /^(?:'([A-Za-z0-9_-]{1,64})'|([A-Za-z0-9_-]{1,64}))$/ },
  { key: 'method', pattern: /^(?:'(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)'|(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS))$/ },
  { key: 'status', pattern: /^(\d{3})$/ },
  { key: 'bytes', pattern: /^(\d{1,12})$/ },
  { key: 'elapsedMs', pattern: /^(\d{1,12})$/ },
  { key: 'errorType', pattern: /^(?:'([A-Za-z0-9_.-]{1,64})'|([A-Za-z0-9_.-]{1,64}))$/ },
  { key: 'upstreamBase', pattern: /^(?:'([A-Za-z0-9_.:/-]{1,120})'|([A-Za-z0-9_.:/-]{1,120}))$/ },
  { key: 'attempt', pattern: /^(\d{1,4})$/ },
];

const BLOCK_FIELD_RE = /^ {2}([A-Za-z][A-Za-z0-9_]*)\s*:\s*(.*)$/;

function extractBlockFields(blockText: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const rawLine of blockText.split(/\r?\n/)) {
    const m = BLOCK_FIELD_RE.exec(rawLine);
    if (!m) continue;
    const key = m[1];
    if (key === 'body') break;
    if (!out.has(key)) {
      out.set(key, m[2].trim().replace(/,$/, '').trim());
    }
  }
  return out;
}

function extractInlineObjectFields(inlineText: string): Map<string, string> {
  const out = new Map<string, string>();
  const entries: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let escaped = false;
  let start = 0;
  let endIdx = inlineText.length;

  for (let i = 0; i < inlineText.length; i += 1) {
    const ch = inlineText[i];
    if (quote !== null) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
    } else if (ch === '{' || ch === '[' || ch === '(') {
      depth += 1;
    } else if (ch === '}' || ch === ']' || ch === ')') {
      if (depth === 0) {
        endIdx = i;
        break;
      }
      depth -= 1;
    } else if (ch === ',' && depth === 0) {
      entries.push(inlineText.slice(start, i));
      start = i + 1;
    }
  }
  if (start < endIdx) {
    entries.push(inlineText.slice(start, endIdx));
  }

  for (const entry of entries) {
    const colonIdx = entry.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = entry.slice(0, colonIdx).trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || key === 'body') continue;
    if (!out.has(key)) {
      out.set(key, entry.slice(colonIdx + 1).trim());
    }
  }
  return out;
}

function rebuildProxyMsg(msg: string, homeDir?: string): string {
  const markerEnd = msg.search(/[\n{]/);
  const markerRaw = (markerEnd >= 0 ? msg.slice(0, markerEnd) : msg).trim();
  const marker = redact(markerRaw, homeDir).slice(0, MAX_MARKER_CHARS);
  if (markerEnd < 0) return marker;
  const extracted =
    msg[markerEnd] === '\n'
      ? extractBlockFields(msg.slice(markerEnd + 1))
      : extractInlineObjectFields(msg.slice(markerEnd + 1));
  const fields: string[] = [];
  const secretTokenRe =
    /^(?:sk-|pk-|rk-|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|eyJ[A-Za-z0-9_-]{8,}|aigw:)/i;
  for (const { key, pattern } of PROXY_FIELDS) {
    const rawVal = extracted.get(key);
    if (!rawVal) continue;
    const m = pattern.exec(rawVal);
    const val = m?.[1] ?? m?.[2];
    if (!val) continue;
    const redacted = redact(val, homeDir);
    if (redacted !== val) continue;
    if (val.split('/').some((segment) => secretTokenRe.test(segment))) {
      continue;
    }
    fields.push(`${key}=${redacted}`);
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
