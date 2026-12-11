export const UPSTREAM_LOOPBACK_REFUSED_CODE = 'upstream_loopback_refused';

export interface RefusedConnection {
  address: string;
  port: number | null;
}

interface ErrnoLike {
  code?: unknown;
  address?: unknown;
  port?: unknown;
  errors?: unknown;
  cause?: unknown;
}

function isLoopbackAddress(address: string): boolean {
  const a = address.trim().toLowerCase();
  if (a === 'localhost' || a === '::1') return true;
  if (a.startsWith('::ffff:')) return isLoopbackAddress(a.slice('::ffff:'.length));
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(a);
}

export function findLoopbackRefusedConnection(err: unknown): RefusedConnection | null {
  const seen = new Set<unknown>();
  const queue: unknown[] = [err];
  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || typeof current !== 'object' || seen.has(current)) continue;
    seen.add(current);
    const e = current as ErrnoLike;
    if (e.code === 'ECONNREFUSED' && typeof e.address === 'string' && isLoopbackAddress(e.address)) {
      const port = typeof e.port === 'number' && Number.isFinite(e.port) ? e.port : null;
      return { address: e.address, port };
    }
    if (Array.isArray(e.errors)) queue.push(...e.errors);
    if (e.cause !== undefined) queue.push(e.cause);
  }
  return null;
}

export interface UpstreamFailureDescription {
  message: string;
  code?: string;
}

export function describeUpstreamRequestFailure(
  err: unknown,
  opts: { viaOutboundProxy: boolean },
): UpstreamFailureDescription {
  const refused = findLoopbackRefusedConnection(err);
  if (!refused) return { message: `upstream unreachable: ${String(err)}` };
  const endpoint = refused.port === null ? refused.address : `${refused.address}:${refused.port}`;
  const what = opts.viaOutboundProxy
    ? `the outbound proxy at ${endpoint} on this machine`
    : `the configured upstream at ${endpoint} on this machine`;
  return {
    code: UPSTREAM_LOOPBACK_REFUSED_CODE,
    message:
      `upstream unreachable: connect ECONNREFUSED ${endpoint} — nothing is listening on that ` +
      `local port, so ${what} is not running. This is not a remote service or subscription ` +
      `problem: if that endpoint is a local proxy or an SSH tunnel, start it and retry.`,
  };
}
