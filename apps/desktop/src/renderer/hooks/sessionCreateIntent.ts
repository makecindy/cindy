interface CreateIntent {
  scope: string;
  digest: string;
  id: string;
  startedAt: number;
  workspaceKind?: 'dialogue' | 'project';
}

const storageKey = 'maker.experimental.pending-create';

export function sessionCreateIntent<T>(ports: {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  scope(): string;
  captureValidity?(): () => boolean;
  newId(): string;
  workspaceKind(workingDir: string): Promise<NonNullable<CreateIntent['workspaceKind']>>;
  digest(value: string): Promise<string>;
}) {
  let pending: { isScopeCurrent: () => boolean; params: string; promise: Promise<T> } | undefined;

  function read(): Partial<CreateIntent> {
    try { return JSON.parse(ports.storage.getItem(storageKey) ?? '{}') ?? {}; }
    catch { return {}; }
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
      const saved = read();
      const reuse = saved.scope === scope && saved.digest === digest && typeof saved.id === 'string' && typeof saved.startedAt === 'number';
      const id = reuse ? saved.id! : ports.newId();
      const startedAt = reuse ? saved.startedAt! : Date.now();
      const workspaceKind = reuse ? saved.workspaceKind : await ports.workspaceKind(params.workingDir);
      assertCurrent();
      ports.storage.setItem(storageKey, JSON.stringify({ scope, digest, id, startedAt, workspaceKind } satisfies CreateIntent));
      const result = await send(id, startedAt, workspaceKind);
      assertScope();
      if (read().id === id) ports.storage.removeItem(storageKey);
      return result;
    }).finally(() => {
      if (pending?.promise === promise) pending = undefined;
    });
    pending = { isScopeCurrent, params: serialized, promise };
    return promise;
  };
}
