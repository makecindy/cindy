const MAX_TRACING_LINE_CHARS = 64 * 1024;
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const LEVEL_RE = /^(TRACE|DEBUG|INFO|WARN|ERROR)$/;
const TEXT_HEADER_RE = /^(?:\d{4}-\d\d-\d\dT\S+[ \t]+)?(TRACE|DEBUG|INFO|WARN|ERROR)[ \t]+/;
const TEXT_SPANS_RE = /^(?:[\w.-]+(?:\{(?:[^"{}\r\n]|"(?:[^"\\\r\n]|\\.)*")*\})?:)+[ \t]+/;
const TEXT_EVENT_RE = /^(\w+(?:::\w+)*):[ \t]+([^\r\n]*)$/;
const TEXT_FIELD_RE = /"(?:[^"\\]|\\.)*(?:"|$)|(?:^|[ \t])([\w.]+)=/g;

type TracingLevel = 'TRACE' | 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';

export type RustTracingEvent = {
  level: TracingLevel;
  target: string;
  message: string;
} & (
  { format: 'text'; fields: Record<string, string | null>; hasSpan: boolean } |
  { format: 'json'; fields: Record<string, unknown> }
);

export function normalizeRustTracingLine(line: string): string {
  return line.replace(ANSI_ESCAPE_RE, '').trim();
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTextFields(body: string): { message: string; fields: Record<string, string | null> } {
  const fields: Record<string, string | null> = Object.create(null);
  let messageEnd = body.length;
  let name: string | undefined;
  let valueStart = 0;
  for (const match of body.matchAll(TEXT_FIELD_RE)) {
    if (!match[1]) continue;
    if (name === undefined) messageEnd = match.index;
    else fields[name] = fields[name] === undefined ? body.slice(valueStart, match.index).trim() : null;
    name = match[1];
    valueStart = match.index + match[0].length;
  }
  if (name !== undefined) fields[name] = fields[name] === undefined ? body.slice(valueStart).trim() : null;
  return { message: body.slice(0, messageEnd).trim(), fields };
}

export function readRustTracingField(event: RustTracingEvent, name: string): unknown {
  const value = event.fields[name];
  if (event.format === 'json' || typeof value !== 'string' || !value.startsWith('"')) return value;
  try {
    return JSON.parse(value) as string;
  } catch {
    return null;
  }
}

export function parseRustTracingEvent(plain: string): RustTracingEvent | undefined {
  if (plain.length > MAX_TRACING_LINE_CHARS) return undefined;
  if (plain.startsWith('{')) {
    let value: unknown;
    try {
      value = JSON.parse(plain);
    } catch {
      return undefined;
    }
    if (!isObject(value)) return undefined;
    const { level, target, fields } = value;
    if (typeof level !== 'string' || !LEVEL_RE.test(level) ||
        typeof target !== 'string' || !isObject(fields)) return undefined;
    const message = typeof fields.message === 'string' ? fields.message.trim() : '';
    return { format: 'json', level: level as TracingLevel, target, message, fields };
  }

  const header = TEXT_HEADER_RE.exec(plain);
  if (!header) return undefined;
  const body = plain.slice(header[0].length);
  const spans = TEXT_SPANS_RE.exec(body);
  const event = (spans && TEXT_EVENT_RE.exec(body.slice(spans[0].length))) || TEXT_EVENT_RE.exec(body);
  if (!event) return undefined;
  return {
    format: 'text',
    level: header[1] as TracingLevel,
    target: event[1]!,
    hasSpan: Boolean(spans),
    ...parseTextFields(event[2]!),
  };
}
