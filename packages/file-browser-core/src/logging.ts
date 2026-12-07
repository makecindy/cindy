export interface CoreLogger {
  debug(...args: unknown[]): void;
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
}

export type CoreLoggerFactory = (scope: string) => CoreLogger;

const noopLogger: CoreLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

let currentFactory: CoreLoggerFactory = () => noopLogger;

export function setFileBrowserCoreLoggerFactory(factory: CoreLoggerFactory): void {
  currentFactory = factory;
}

export function scopedLogger(scope: string): CoreLogger {
  let cached: CoreLogger | null = null;
  let cachedFrom: CoreLoggerFactory | null = null;
  const resolve = (): CoreLogger => {
    if (!cached || cachedFrom !== currentFactory) {
      cached = currentFactory(scope);
      cachedFrom = currentFactory;
    }
    return cached;
  };
  return {
    debug: (...args) => resolve().debug(...args),
    info: (...args) => resolve().info(...args),
    warn: (...args) => resolve().warn(...args),
    error: (...args) => resolve().error(...args),
  };
}
