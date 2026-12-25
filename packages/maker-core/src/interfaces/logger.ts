export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export interface Logger {
  trace(msg: string, ctx?: Record<string, unknown>): void;
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  fatal(msg: string, ctx?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

export function createConsoleLogger(scope = 'maker'): Logger {
  const make = (level: LogLevel) => (msg: string, ctx?: Record<string, unknown>): void => {
    const line = ctx ? `[${scope}] ${msg} ${JSON.stringify(ctx)}` : `[${scope}] ${msg}`;
    if (level === 'error' || level === 'fatal') {
      console.error(line);
    } else if (level === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  };
  return {
    trace: make('trace'),
    debug: make('debug'),
    info: make('info'),
    warn: make('warn'),
    error: make('error'),
    fatal: make('fatal'),
    child(sub) {
      return createConsoleLogger(`${scope}/${sub}`);
    },
  };
}
