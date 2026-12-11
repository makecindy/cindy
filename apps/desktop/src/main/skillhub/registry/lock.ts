const queues = new Map<string, Promise<unknown>>();

export async function withLock<T>(skillName: string, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(skillName) ?? Promise.resolve();
  const next = prev.then(() => fn(), () => fn());
  queues.set(skillName, next);
  try {
    return await next;
  } finally {
    if (queues.get(skillName) === next) queues.delete(skillName);
  }
}
