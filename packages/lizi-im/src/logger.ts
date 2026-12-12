export interface Logger {
  trace(...args: unknown[]): void;
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  fatal(...args: unknown[]): void;
}

export function defaultLogger(scope: string): Logger {
  const prefix = `[${scope}]`;
  return {
    trace: (...a) => console.debug(prefix, ...a),
    debug: (...a) => console.debug(prefix, ...a),
    info: (...a) => console.log(prefix, ...a),
    warn: (...a) => console.warn(prefix, ...a),
    error: (...a) => console.error(prefix, ...a),
    fatal: (...a) => console.error(prefix, ...a),
  };
}
