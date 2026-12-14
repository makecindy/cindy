import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { assertProjectRootSync, type ProjectRootIdentity } from '@cindy/maker-core/project-root-identity';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { DOCUMENT_LIFETIME_MS, PICKER_GRANT_TTL_MS, type ClientDirectorySelection } from '../../../desktop/src/main/maker-ipc/writableDirectoryPickerGrant.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

type Stream = { id: string; signal: AbortSignal; current?(stamp: HostIpcOwnerStamp): boolean };
type Scope = { stream?: Stream; document: string; instance: string; owner: HostIpcOwnerStamp };
const deny = (): never => { throwIpcError('PERMISSION_DENIED', 'The window document or directory selection is no longer authorized'); };
const contexts = new WeakMap<object, {
  signal: AbortSignal;
  check(): void;
  capture(sessionId: string, retained: readonly ProjectRootIdentity[]): {
    assertCurrent(): void;
    assertDirectories(dirs: readonly string[]): void;
  };
}>();

export function getHostDocumentLifetime(context: object) {
  const life = contexts.get(context) ?? deny();
  life.check();
  return life.signal;
}

type WritableDirectoryTarget = {
  retained: readonly ProjectRootIdentity[];
  workingDir: string | undefined;
  apply(dirs: string[], beforeMutation: () => void): Promise<void>;
  persist(dirs: string[], beforeCommit: () => void): Promise<void>;
  terminate(): Promise<unknown>;
};

export function captureWritableGrant(context: object, sessionId: string, target: WritableDirectoryTarget) {
  const guard = (contexts.get(context) ?? deny()).capture(sessionId, target.retained);
  const checked = (dirs: string[], admission: () => void) => () => {
    admission();
    guard.assertDirectories(dirs);
  };
  return { ...guard, workingDir: target.workingDir,
    apply(dirs: string[], beforeMutation: () => void) {
      const check = checked(dirs, beforeMutation);
      check();
      return target.apply(dirs, check);
    },
    persist(dirs: string[], beforeCommit: () => void) {
      const check = checked(dirs, beforeCommit);
      check();
      return target.persist(dirs, check);
    },
    terminate() {
      guard.assertCurrent();
      return target.terminate();
    },
  };
}

function isRoot(value: unknown): value is ProjectRootIdentity {
  if (!value || typeof value !== 'object') return false;
  const r = value as ProjectRootIdentity;
  return typeof r.path === 'string' && path.isAbsolute(r.path) && typeof r.canonical === 'string' && path.isAbsolute(r.canonical)
    && Array.isArray(r.ancestors) && r.ancestors.length > 0 && r.ancestors.length <= 1024
    && r.ancestors.every(id => typeof id === 'string' && /^\d+:\d+$/.test(id));
}

function verifyRoot(root: ProjectRootIdentity) {
  try { assertProjectRootSync(root); } catch { deny(); }
}

export function createHostDocumentRegistry(now = Date.now) {
  type Document = {
    document: string; created: number; born: number; ticket: string; abort: AbortController; expires: number; timer?: NodeJS.Timeout;
    stream?: Stream; used: Map<string, number>;
  };
  const active = new Map<string, Document>();
  const retired = new Map<string, number>();
  let refuseBefore = -Infinity;
  const key = (s: Scope) => JSON.stringify([s.document, s.owner.dataOwnerId, s.owner.ownerGeneration, !!s.stream]);
  const createdAt = (document: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(document)
    ? Number.parseInt(document.slice(0, 8) + document.slice(9, 13), 16) : 0;
  function close(id: string, created: number) {
    const life = active.get(id);
    active.delete(id);
    if (retired.size >= 4096 && !retired.has(id)) {
      const oldest = retired.keys().next().value!;
      refuseBefore = Math.max(refuseBefore, retired.get(oldest)!);
      retired.delete(oldest);
    }
    retired.set(id, created);
    if (life) {
      clearTimeout(life.timer);
      life.used.clear();
      life.abort.abort();
    }
  }
  function get(id: string) {
    const life = active.get(id);
    if (life && life.expires <= now()) { close(id, life.created); return undefined; }
    return life;
  }
  function arm(id: string, life: Document, until: number) {
    clearTimeout(life.timer);
    life.expires = until;
    life.timer = setTimeout(() => { if (active.get(id) === life) close(id, life.created); }, Math.max(1, until - now()));
    life.timer.unref();
  }
  return {
    authenticated(streamId: string, document: string, owner: HostIpcOwnerStamp, ownerIsCurrent: () => boolean) {
      const id = JSON.stringify([document, owner.dataOwnerId, owner.ownerGeneration, true]);
      const life = get(id);
      const stream = life?.stream;
      if (!life || !stream || stream.id !== streamId || life.document !== document) return null;
      const live = () => get(id) === life && !stream.signal.aborted && !life.abort.signal.aborted
        && stream.current?.(owner) !== false && ownerIsCurrent();
      if (!live()) return null;
      return Object.freeze({ id: document, signal: life.abort.signal, assertCurrent() { if (!live()) deny(); } });
    },
    control(scope: Scope, operation: unknown, born: unknown, ticket: unknown, sent: unknown) {
      const id = key(scope);
      const created = createdAt(scope.document);
      const stream = scope.stream;
      if (stream?.signal.aborted) return deny();
      if (stream && (operation === 'retire' || operation === 'release')) {
        const life = get(id);
        if (!life || life.stream !== stream || ticket !== life.ticket) return deny();
        close(id, created);
        return true;
      }
      if (operation === 'retire') {
        close(scope.document, created);
        for (const [key, life] of active) if (!life.stream && life.document === scope.document) close(key, created);
        return true;
      }
      if (operation === 'release') { close(id, created); return true; }
      const time = now();
      const life = get(id);
      if (operation === 'renew') {
        if (!life || life.stream !== stream || ticket !== life.ticket || typeof sent !== 'number' || !Number.isSafeInteger(sent)
          || sent > time || sent + DOCUMENT_LIFETIME_MS <= time) return deny();
        arm(id, life, Math.max(life.expires, sent + DOCUMENT_LIFETIME_MS));
        return true;
      }
      if (operation !== 'open' || typeof born !== 'number' || !Number.isSafeInteger(born)
        || born > time || born + DOCUMENT_LIFETIME_MS <= time || retired.has(id) || (!stream && retired.has(scope.document)) || (!life && created <= refuseBefore)) return deny();
      if (life) return life.stream === stream && life.born === born ? life.ticket : deny();
      if (active.size >= 4096) return deny();
      const next: Document = { stream, document: scope.document, born, created, ticket: randomUUID(), abort: new AbortController(), expires: 0, used: new Map() };
      active.set(id, next);
      stream?.signal.addEventListener('abort', () => {
        if (active.get(id) === next) {
          close(id, created);
          retired.delete(id);
        }
      }, { once: true, signal: next.abort.signal });
      arm(id, next, born + DOCUMENT_LIFETIME_MS);
      return next.ticket;
    },
    bind(context: object, scope: Scope, ticket: unknown, checkOwner: () => boolean, writable: boolean, args: unknown[], packet?: unknown) {
      const id = key(scope);
      const life = get(id);
      if (!life || life.stream !== scope.stream || life.ticket !== ticket) return deny();
      const check = () => { if (!checkOwner() || get(id) !== life) deny(); };
      const session = args[0];
      const dirs = args[1];
      const picks: ClientDirectorySelection[] = [];
      if (packet !== undefined) {
        if (!writable || !Array.isArray(packet) || packet.length > 256 || !Array.isArray(dirs)) return deny();
        for (const p of packet) {
          if (!p || typeof p !== 'object' || !isRoot(p.root) || !dirs.includes(p.root.path)
            || p.instance !== scope.instance || p.document !== scope.document || typeof session !== 'string' || p.sessionId !== session
            || !matchesHostIpcOwnerStamp(p.owner, scope.owner) || typeof p.id !== 'string' || !/^[0-9a-f-]{36}$/.test(p.id)
            || !Number.isSafeInteger(p.expiresAt) || p.expiresAt <= now() || p.expiresAt > now() + PICKER_GRANT_TTL_MS
            || picks.some(prior => prior.id === p.id || prior.root.path === p.root.path)) return deny();
          picks.push(p);
        }
      }
      let captured = false;
      contexts.set(context, { signal: life.abort.signal, check, capture(sessionId, retained) {
        check();
        if (captured || !writable || session !== sessionId || !Array.isArray(dirs)) return deny();
        const time = now();
        for (const [used, expiry] of life.used) if (expiry <= time) life.used.delete(used);
        const allowed = new Map(retained.map(root => [root.path, { root, expiresAt: Infinity }]));
        if (life.used.size + picks.length > 2048) return deny();
        for (const pick of picks) {
          if (life.used.has(pick.id) || pick.expiresAt <= time) return deny();
          verifyRoot(pick.root);
          allowed.set(pick.root.path, pick);
        }
        const assertDirectories = (paths: readonly string[]) => {
          check();
          for (const directory of paths) {
            const selected = allowed.get(directory) ?? deny();
            if (selected.expiresAt <= now()) deny();
            verifyRoot(selected.root);
          }
        };
        assertDirectories(dirs);
        for (const pick of picks) life.used.set(pick.id, pick.expiresAt);
        captured = true;
        return { assertCurrent() {
          check();
          if (picks.some(pick => pick.expiresAt <= now())) deny();
        }, assertDirectories };
      } });
    },
  };
}
