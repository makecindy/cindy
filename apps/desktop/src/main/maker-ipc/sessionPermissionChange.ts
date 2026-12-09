const permissionChanges = new Map<string, Promise<void>>();

export function withSessionPermissionChange<T>(
  sessionId: string,
  change: () => Promise<T>,
): Promise<T> {
  const previous = permissionChanges.get(sessionId) ?? Promise.resolve();
  const operation = previous.then(change);
  const settled = operation.then(() => undefined, () => undefined);
  permissionChanges.set(sessionId, settled);
  return operation.finally(() => {
    if (permissionChanges.get(sessionId) === settled) permissionChanges.delete(sessionId);
  });
}
