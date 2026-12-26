import type { ReceivedShareHostSession } from './receivedShareHostLookupCore.js';

export interface ReceivedDirectoryShareSessionSources {
  session(): ReceivedShareHostSession | null | undefined;
  passportId?(): string | null | undefined;
  isCurrent?(): boolean;
  isHeld?(): boolean;
}

export interface ReceivedDirectoryShareSessionAdapter {
  shareSession(): ReceivedShareHostSession | null;
  active(): boolean;
  close(): void;
}

export function createReceivedDirectoryShareSessionAdapter(
  sources: ReceivedDirectoryShareSessionSources,
): ReceivedDirectoryShareSessionAdapter {
  let closed = false;

  const scopeAllowed = (): boolean => {
    if (closed) return false;
    try {
      if (sources.isCurrent && !sources.isCurrent()) return false;
      if (sources.isHeld && sources.isHeld()) return false;
      return true;
    } catch {
      return false;
    }
  };

  const readLive = (): ReceivedShareHostSession | null => {
    if (!scopeAllowed()) return null;
    try {
      const live = sources.session();
      if (!live || !live.authority?.current?.()) return null;
      return live;
    } catch {
      return null;
    }
  };

  const shareSession = (): ReceivedShareHostSession | null => {
    const live = readLive();
    if (!live) return null;
    const assertLive = (): ReceivedShareHostSession => {
      if (readLive() !== live) {
        throw new Error('Received share session is no longer current');
      }
      return live;
    };
    const readPassport = sources.passportId || live.passportId
      ? () => {
          const active = assertLive();
          const outer = sources.passportId ? sources.passportId() : undefined;
          const inner = active.passportId ? active.passportId() : undefined;
          const normalizedOuter = typeof outer === 'string' && outer.length > 0 ? outer : null;
          const normalizedInner = typeof inner === 'string' && inner.length > 0 ? inner : null;
          if (normalizedOuter && normalizedInner && normalizedOuter !== normalizedInner) {
            throw new Error('Received share session passport mismatch');
          }
          return normalizedOuter ?? normalizedInner ?? outer ?? inner ?? null;
        }
      : undefined;
    return Object.freeze({
      access: Object.freeze({
        receivedShares: () => {
          if (readLive() !== live) return null;
          try {
            return live.access.receivedShares();
          } catch {
            return null;
          }
        },
      }),
      authority: Object.freeze({
        current: () => readLive() === live,
      }),
      ownerStamp: () => assertLive().ownerStamp(),
      ...(readPassport ? { passportId: readPassport } : {}),
    });
  };

  return {
    shareSession,
    active: () => readLive() !== null,
    close() {
      closed = true;
    },
  };
}
