interface CreateIntent {
  scope: string;
  digest: string;
  id: string;
  startedAt: number;
}

const storageKey = 'maker.experimental.pending-create';

export function sessionCreateIntent<T>(ports: {
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;
  scope(): string;
  newId(): string;
  digest(value: string): Promise<string>;
}) {
  let pending: { scope: string; params: string; promise: Promise<T> } | undefined;

  function read(): Partial<CreateIntent> {
    try { return JSON.parse(ports.storage.getItem(storageKey) ?? '{}') ?? {}; }
    catch { return {}; }
  }

  return (params: Record<string, unknown>, send: (id: string, startedAt: number) => Promise<T>): Promise<T> => {
    const scope = ports.scope();
    const serialized = JSON.stringify(Object.entries(params).sort(([a], [b]) => a.localeCompare(b)));
    if (pending?.scope === scope && pending.params === serialized) return pending.promise;
    const assertCurrent = () => {
      if (ports.scope() !== scope || pending?.promise !== promise) throw new Error('[OWNER_CHANGED] Task creation superseded');
    };
    const promise: Promise<T> = ports.digest(serialized).then(async digest => {
      assertCurrent();
      const saved = read();
      const reuse = saved.scope === scope && saved.digest === digest && typeof saved.id === 'string' && typeof saved.startedAt === 'number';
      const id = reuse ? saved.id! : ports.newId();
      const startedAt = reuse ? saved.startedAt! : Date.now();
      ports.storage.setItem(storageKey, JSON.stringify({ scope, digest, id, startedAt } satisfies CreateIntent));
      const result = await send(id, startedAt);
      assertCurrent();
      if (read().id === id) ports.storage.removeItem(storageKey);
      return result;
    }).finally(() => {
      if (pending?.promise === promise) pending = undefined;
    });
    pending = { scope, params: serialized, promise };
    return promise;
  };
}
