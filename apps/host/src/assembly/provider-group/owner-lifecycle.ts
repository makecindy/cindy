export const HOST_OWNER_LIFECYCLE_NOTES = {
  role: '属主装配的生命周期钩子：各域在 wiring 注册时一并登记退役与关闭，main.ts 只在属主退役和进程关闭两处各调一次通用入口，不再按域加行。',
  retire: '退役按登记顺序依次等各域排空写入；某一域失败不挡后面的域，全部跑完后再把失败一起抛出。',
  close: '关闭交给各域自己的 close，各域在关闭里先排空写入（分组属主的 dispose 先 drained）再撤资源；每个域只关一次，关闭后撤下登记。关闭入口不抛错，失败交给 onError，进程关闭路径不会因此中断。',
} as const;

export interface HostOwnerLifecycle {
  retire?(): Promise<void>;
  close?(): Promise<void>;
}

const registry = new WeakMap<object, Set<HostOwnerLifecycle>>();

export function registerHostOwnerLifecycle(host: object, lifecycle: HostOwnerLifecycle): () => void {
  let owned = registry.get(host);
  if (!owned) registry.set(host, owned = new Set());
  owned.add(lifecycle);
  return () => { registry.get(host)?.delete(lifecycle); };
}

export async function retireHostOwners(host: object): Promise<void> {
  const errors: unknown[] = [];
  for (const lifecycle of [...registry.get(host) ?? []]) {
    try { await lifecycle.retire?.(); } catch (error) { errors.push(error); }
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length) throw new AggregateError(errors, 'Host owner retirement failed');
}

export async function closeHostOwners(host: object, onError: (error: unknown) => void = () => {}): Promise<void> {
  const owned = registry.get(host);
  const closing = [...owned ?? []];
  owned?.clear();
  await Promise.all(closing.map(async lifecycle => {
    try { await lifecycle.close?.(); } catch (error) { onError(error); }
  }));
}
