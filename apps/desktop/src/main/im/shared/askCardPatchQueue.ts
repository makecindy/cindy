const askPatchChain = new Map<string, Promise<void>>();

export function enqueueAskCardPatch(
  requestId: string,
  fn: () => Promise<void>,
): Promise<void> {
  const prev = askPatchChain.get(requestId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  askPatchChain.set(requestId, next);
  next.finally(() => {
    if (askPatchChain.get(requestId) === next) askPatchChain.delete(requestId);
  });
  return next;
}
