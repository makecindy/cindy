import dns from 'node:dns';

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address?: string | dns.LookupAddress[],
  family?: number,
) => void;

export type DnsLookupFn = (
  hostname: string,
  options: dns.LookupOptions | LookupCallback,
  callback?: LookupCallback,
) => void;

export interface DnsFallbackLookupOptions {
  lookupImpl?: DnsLookupFn;
  slowFallbackMs?: number;
  log?: {
    info(...args: unknown[]): void;
    warn(...args: unknown[]): void;
  };
}

export const DNS_SLOW_FALLBACK_MS = 4_000;

interface CachedAddress {
  address: string;
  family: number;
}

export function createDnsFallbackLookup(opts: DnsFallbackLookupOptions = {}): DnsLookupFn {
  const lookupImpl: DnsLookupFn = opts.lookupImpl ?? (dns.lookup as unknown as DnsLookupFn);
  const slowFallbackMs = opts.slowFallbackMs ?? DNS_SLOW_FALLBACK_MS;
  const log = opts.log;
  const cache = new Map<string, CachedAddress>();

  return (hostname, optionsOrCb, maybeCb) => {
    const options: dns.LookupOptions = typeof optionsOrCb === 'function' ? {} : optionsOrCb;
    const callback = (typeof optionsOrCb === 'function' ? optionsOrCb : maybeCb) as LookupCallback;

    if (options.all) {
      lookupImpl(hostname, options, callback);
      return;
    }

    const cacheKey = `${hostname}|${options.family ?? 0}`;
    const cached = cache.get(cacheKey);
    let settled = false;

    const settle = (err: NodeJS.ErrnoException | null, address?: string, family?: number): void => {
      if (settled) return;
      settled = true;
      if (slowTimer) clearTimeout(slowTimer);
      callback(err, address, family);
    };

    const slowTimer = cached
      ? setTimeout(() => {
          log?.warn(
            `DNS lookup slow (>${slowFallbackMs}ms) for ${hostname}; using cached ${cached.address}`,
          );
          settle(null, cached.address, cached.family);
        }, slowFallbackMs)
      : null;
    (slowTimer as unknown as { unref?: () => void } | null)?.unref?.();

    lookupImpl(hostname, options, (err, address, family) => {
      if (!err && typeof address === 'string' && address) {
        cache.set(cacheKey, { address, family: typeof family === 'number' ? family : 4 });
      }
      if (settled) return;
      if (err && cached) {
        log?.warn(
          `DNS lookup failed for ${hostname} (${err.code ?? err.message}); falling back to cached ${cached.address}`,
        );
        settle(null, cached.address, cached.family);
        return;
      }
      settle(err, typeof address === 'string' ? address : undefined, family);
    });
  };
}
