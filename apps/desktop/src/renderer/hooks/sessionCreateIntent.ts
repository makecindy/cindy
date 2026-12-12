interface CreateIntent {
  scope: string;
  digest: string;
  id: string;
  startedAt: number;
  workspaceKind?: 'dialogue' | 'project';
}

const storageKey = 'maker.experimental.pending-create';
const maxPendingIntents = 8;

export function sessionCreateIntent<T>(ports: {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  scope(): string;
  captureValidity?(): () => boolean;
  newId(): string;
  workspaceKind(workingDir: string): Promise<NonNullable<CreateIntent['workspaceKind']>>;
  digest(value: string): Promise<string>;
}) {
  type Request = {
    isScopeCurrent: () => boolean;
    params: string;
    promise: Promise<T>;
    intent?: Pick<CreateIntent, 'scope' | 'digest' | 'id'>;
  };
  let pending: Request | undefined;
  const inFlight = new Map<string, Request>();

  function read(): CreateIntent[] {
    try {
      const saved = JSON.parse(ports.storage.getItem(storageKey) ?? 'null');
      return (Array.isArray(saved) ? saved : [saved]).filter((entry): entry is CreateIntent =>
        typeof entry?.scope === 'string' && typeof entry.digest === 'string' &&
        typeof entry.id === 'string' && typeof entry.startedAt === 'number');
    } catch { return []; }
  }

  function write(entries: CreateIntent[]) {
    if (entries.length) ports.storage.setItem(storageKey, JSON.stringify(entries));
    else ports.storage.removeItem(storageKey);
    for (const [key, request] of inFlight) {
      const intent = request.intent;
      if (intent && !entries.some(entry =>
        entry.scope === intent.scope && entry.digest === intent.digest && entry.id === intent.id)) inFlight.delete(key);
    }
  }

  return (params: { workingDir: string }, send: (id: string, startedAt: number, workspaceKind: CreateIntent['workspaceKind']) => Promise<T>): Promise<T> => {
    const scope = ports.scope();
    const isValid = ports.captureValidity?.();
    const isScopeCurrent = () => ports.scope() === scope && (isValid?.() ?? true);
    const serialized = JSON.stringify(Object.entries(params).sort(([a], [b]) => a.localeCompare(b)));
    const requestKey = JSON.stringify([scope, serialized]);
    const dispatched = inFlight.get(requestKey);
    if (dispatched?.isScopeCurrent()) {
      pending = dispatched;
      return dispatched.promise;
    }
    if (dispatched) inFlight.delete(requestKey);
    if (pending?.params === serialized && pending.isScopeCurrent()) return pending.promise;
    const assertScope = () => {
      if (!isScopeCurrent()) throw new Error('[OWNER_CHANGED] Task creation scope changed');
    };
    const assertCurrent = () => {
      assertScope();
      if (pending?.promise !== promise) throw new Error('Task creation superseded');
    };
    const promise: Promise<T> = ports.digest(serialized).then(async digest => {
      assertCurrent();
      const matches = (entry: CreateIntent) => entry.scope === scope && entry.digest === digest;
      const saved = read().find(matches);
      const id = saved?.id ?? ports.newId();
      const startedAt = saved?.startedAt ?? Date.now();
      const workspaceKind = saved ? saved.workspaceKind : await ports.workspaceKind(params.workingDir);
      assertCurrent();
      request.intent = { scope, digest, id };
      if (!saved) write([...read(), { scope, digest, id, startedAt, workspaceKind }].slice(-maxPendingIntents));
      inFlight.set(requestKey, request);
      const result = await send(id, startedAt, workspaceKind);
      assertScope();
      const entries = read();
      const remaining = entries.filter(entry => !matches(entry) || entry.id !== id);
      if (remaining.length !== entries.length) write(remaining);
      return result;
    }).finally(() => {
      if (pending?.promise === promise) pending = undefined;
      if (inFlight.get(requestKey)?.promise === promise) inFlight.delete(requestKey);
    });
    const request: Request = { isScopeCurrent, params: serialized, promise };
    pending = request;
    return promise;
  };
}
