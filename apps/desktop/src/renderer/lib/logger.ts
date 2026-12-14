export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

const isProd = import.meta.env.PROD;

function stringifyArg(a: unknown): string {
  if (typeof a === 'string') return a;
  if (a instanceof Error) return a.stack || a.message;
  if (a === undefined) return 'undefined';
  if (a === null) return 'null';
  try {
    return JSON.stringify(a);
  } catch {
    return String(a);
  }
}

function stringify(args: unknown[]): string {
  return args.map(stringifyArg).join(' ');
}

function forward(level: LogLevel, scope: string, args: unknown[]): void {
  try {
    window.electronAPI?.logToMain?.(level, scope, stringify(args));
  } catch {
  }
}

function devMirror(level: LogLevel, scope: string, args: unknown[]): void {
  if (isProd) return;
  const tag = `[${level}] [${scope}]`;
  if (level === 'error' || level === 'fatal') console.error(tag, ...args);
  else if (level === 'warn') console.warn(tag, ...args);
  else if (level === 'trace' || level === 'debug') console.debug(tag, ...args);
  else console.log(tag, ...args);
}

function emit(level: LogLevel, scope: string, args: unknown[]): void {
  devMirror(level, scope, args);
  forward(level, scope, args);
}

export interface Logger {
  trace(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  fatal(...args: unknown[]): void;
}

export function createLogger(scope: string): Logger {
  return {
    trace: (...args) => emit('trace', scope, args),
    debug: (...args) => emit('debug', scope, args),
    info: (...args) => emit('info', scope, args),
    warn: (...args) => emit('warn', scope, args),
    error: (...args) => emit('error', scope, args),
    fatal: (...args) => emit('fatal', scope, args),
  };
}

export function maskPath(p: string | null | undefined): string {
  if (!p) return '<null>';
  const sep = p.includes('\\') ? '\\' : '/';
  const parts = p.split(sep).filter((s) => s.length > 0);
  if (parts.length <= 2) return p;
  return `...${sep}${parts.slice(-2).join(sep)}`;
}

export function maskEmail(e: string | null | undefined): string {
  if (!e) return '<none>';
  const at = e.indexOf('@');
  if (at <= 0) return '***';
  const domain = e.slice(at);
  const local = e.slice(0, at);
  if (local.length < 2) return `***${domain}`;
  return `${local[0]}***${domain}`;
}
