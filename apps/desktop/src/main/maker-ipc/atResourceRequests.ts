const active = new WeakMap<object, Map<string, AbortController>>();

export async function withAtResourceRequest<T>(sender: object | undefined, source: unknown,
  run: (signal?: AbortSignal) => Promise<T>): Promise<T> {
  if (!sender || typeof source !== 'string' || !source.length || source.length > 128) return run();
  const requests = active.get(sender) ?? new Map<string, AbortController>();
  active.set(sender, requests);
  requests.get(source)?.abort();
  const controller = new AbortController();
  requests.set(source, controller);
  try {
    return await run(controller.signal);
  } finally {
    if (requests.get(source) === controller) requests.delete(source);
  }
}
