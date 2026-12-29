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
  let pending: { isScopeCurrent: () => boolean; params: string; promise: Promise<T> } | undefined;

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
  }

  return (params: { workingDir: string }, send: (id: string, startedAt: number, workspaceKind: CreateIntent['workspaceKind']) => Promise<T>): Promise<T> => {
    const scope = ports.scope();
    const isValid = ports.captureValidity?.();
    const isScopeCurrent = () => ports.scope() === scope && (isValid?.() ?? true);
    const serialized = JSON.stringify(Object.entries(params).sort(([a], [b]) => a.localeCompare(b)));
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
      if (!saved) write([...read(), { scope, digest, id, startedAt, workspaceKind }].slice(-maxPendingIntents));
      const result = await send(id, startedAt, workspaceKind);
      assertScope();
      const entries = read();
      const remaining = entries.filter(entry => !matches(entry) || entry.id !== id);
      if (remaining.length !== entries.length) write(remaining);
      return result;
    }).finally(() => {
      if (pending?.promise === promise) pending = undefined;
    });
    pending = { isScopeCurrent, params: serialized, promise };
    return promise;
  };
}
