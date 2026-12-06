const MAX_TRACING_LINE_CHARS = 64 * 1024;
// biome-ignore lint/suspicious/noControlCharactersInRegex: ESC starts the ANSI colour codes Codex writes.
const ANSI_ESCAPE_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const LEVEL_RE = /^(TRACE|DEBUG|INFO|WARN|ERROR)$/;
const TEXT_HEADER_RE = /^(?:\d{4}-\d\d-\d\dT\S+[ \t]+)?(TRACE|DEBUG|INFO|WARN|ERROR)[ \t]+/;
// tracing-subscriber Full prefixes the target with colon-separated spans, optionally with fields.
const TEXT_SPANS_RE = /^(?:[\w.-]+(?:\{(?:[^"{}\r\n]|"(?:[^"\\\r\n]|\\.)*")*\})?:)+[ \t]+/;
const TEXT_EVENT_RE = /^(\w+(?:::\w+)*):[ \t]+([^\r\n]*)$/;
// Visit field boundaries and skip quoted values, which can themselves contain name=value.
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
    // Preserve the fact that a field was present even when its value cannot be read.
    return null;
  }
}

/** Reads Codex's default tracing-subscriber formats. Span fields stay outside the event. */
export function parseRustTracingEvent(plain: string): RustTracingEvent | undefined {
  if (plain.length > MAX_TRACING_LINE_CHARS) return undefined;
  if (plain.startsWith('{')) {
    let value: unknown;
    try {
      value = JSON.parse(plain);
    } catch {
      // Malformed stderr still goes through the caller's diagnostic/privacy policy.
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
