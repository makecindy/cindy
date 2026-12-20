import { randomUUID } from 'node:crypto';
import type { HostPromptDocumentTarget } from '../../host-confirmations.js';
import { installedGhostLogicalIdentity, pluginStoragePart } from '../../../../desktop/src/shared/pluginIdentity.js';
import type { InstalledGhost } from '../../../../desktop/src/shared/ghost.js';

type Registration = HostPromptDocumentTarget['registration'];
type Origin = {
  target: HostPromptDocumentTarget;
  registration: Registration;
  isReplyCurrent(): boolean;
  release(): void;
};
type Pending = { ended?: Set<string>; finish(result?: unknown): boolean };
type Session = {
  origin: Origin;
  instance: string;
  identity: string;
  key: string;
  active: Set<string>;
  pending: Map<string, Pending>;
  abort(): void;
};

const channel = 'ghosts:live-screen-view';
const unavailable = { ok: false, errorCode: 'HOST_NOT_READY', message: 'Original screen viewer unavailable' };

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function createPluginLiveScreens(capture: (check: () => boolean) => Origin | null, timeoutMs = 45_000) {
  const sessions = new Map<string, Session>();
  function retire(session: Session) {
    if (sessions.get(session.instance) !== session) return;
    sessions.delete(session.instance);
    const { origin, abort, key } = session;
    origin.registration.signal.removeEventListener('abort', abort);
    origin.release();
    for (const item of session.pending.values()) item.finish();
    if (!origin.registration.signal.aborted) {
      try { origin.target.send(channel, { key, retire: true }); } catch {}
    }
  }

  function idle(session: Session) {
    if (!session.active.size && !session.pending.size) retire(session);
  }

  function acquire(instance: string, identity: string, current: () => boolean) {
    const previous = sessions.get(instance);
    if (previous) {
      if (previous.identity === identity && previous.origin.isReplyCurrent()) return previous;
      retire(previous);
    }
    const origin = capture(current);
    if (!origin) return;
    if (!origin.isReplyCurrent()) {
      origin.release();
      return;
    }
    const session: Session = {
      origin, instance, identity, key: randomUUID(), active: new Set(), pending: new Map(),
      abort: () => retire(session),
    };
    sessions.set(instance, session);
    origin.registration.signal.addEventListener('abort', session.abort, { once: true });
    return session;
  }

  return {
    busy: (id: string) => sessions.has(id),
    invalidate(id?: string) {
      for (const session of sessions.values()) if (id === undefined || session.instance === id) retire(session);
    },
    async handle(instance: string, ghost: InstalledGhost, raw: unknown, current: () => boolean) {
      if (!ghost.enabled || !ghost.manifest.node || ghost.manifest.liveScreen !== true || !current())
        return { ok: false, errorCode: 'PERMISSION_DENIED' };
      if (!record(raw) || !['screens', 'open', 'close'].includes(String(raw.op)))
        return { ok: false, errorCode: 'INVALID_ARGUMENT' };
      const identity = pluginStoragePart(installedGhostLogicalIdentity(ghost));
      const session = acquire(instance, identity, current);
      if (!session || session.pending.size >= 16) return unavailable;
      const { origin, key, pending } = session;
      const requestId = randomUUID();
      return new Promise<unknown>(resolve => {
        const ended = raw.op === 'open' ? new Set<string>() : undefined;
        const timer = setTimeout(() => retire(session), timeoutMs);
        const finish = (result?: unknown) => {
          if (!pending.delete(requestId)) return false;
          clearTimeout(timer);
          if (sessions.get(instance) !== session || !current() || !origin.isReplyCurrent() || !record(result)) {
            resolve(unavailable);
            retire(session);
            return false;
          }
          if (result.ok === true && raw.op === 'open' && typeof result.view === 'string') {
            if (ended?.has(result.view)) {
              resolve(unavailable);
              idle(session);
              return false;
            }
            session.active.add(result.view);
          }
          if (result.ok === true && raw.op === 'close' && typeof raw.view === 'string') session.active.delete(raw.view);
          resolve(result);
          idle(session);
          return true;
        };
        pending.set(requestId, { finish, ended });
        const request = { op: raw.op, deviceId: raw.deviceId, id: raw.id, view: raw.view };
        try {
          if (!origin.target.send(channel, { requestId, key, identity, request })) retire(session);
        } catch { retire(session); }
      });
    },
    resolve(registration: Registration, raw: unknown) {
      if (!record(raw) || registration.signal.aborted) return false;
      for (const session of sessions.values()) {
        if (session.key !== raw.key || session.origin.registration !== registration) continue;
        if (typeof raw.ended === 'string') {
          for (const item of session.pending.values()) item.ended?.add(raw.ended);
          session.active.delete(raw.ended);
          idle(session);
          return true;
        }
        return typeof raw.requestId === 'string' && session.pending.get(raw.requestId)?.finish(raw.result) === true;
      }
      return false;
    },
  };
}
