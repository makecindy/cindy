import { sanitizeNaming, sanitizeNamingString } from './sanitize-naming.js';

export { redactSensitiveText, redactToolPayloadText } from './_local/redact.js';

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface SubsystemLogger {
  trace(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  fatal(...args: unknown[]): void;
  child(sub: string): SubsystemLogger;
}

export type LogSink = (level: LogLevel, scope: string, args: unknown[]) => void;

const defaultSink: LogSink = (level, scope, args) => {
  if (level === 'warn' || level === 'error' || level === 'fatal') {
    // eslint-disable-next-line no-console
    (console[level === 'fatal' ? 'error' : level] as (...a: unknown[]) => void)(
      `[browser:${scope}]`,
      ...args,
    );
  }
};

let activeSink: LogSink = defaultSink;

export function setBrowserRuntimeLogSink(sink: LogSink | null): void {
  activeSink = sink ?? defaultSink;
}

function makeLogger(scope: string): SubsystemLogger {
  const at =
    (level: LogLevel) =>
    (...args: unknown[]) =>
      activeSink(level, sanitizeNamingString(scope), args.map((a) => sanitizeNaming(a)));
  return {
    trace: at('trace'),
    debug: at('debug'),
    info: at('info'),
    warn: at('warn'),
    error: at('error'),
    fatal: at('fatal'),
    child: (sub: string) => makeLogger(`${scope}/${sub}`),
  };
}

export function createSubsystemLogger(name: string): SubsystemLogger {
  return makeLogger(name);
}
