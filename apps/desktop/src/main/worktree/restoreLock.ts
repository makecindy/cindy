const restoreMutationTails = new Map<string, Promise<void>>();
let nextRestoreMutationVersion = 0;
const restoreMutationVersions = new Map<string, number>();

export function getWorktreeRestoreMutationVersion(sessionId: string): number {
  return restoreMutationVersions.get(sessionId) ?? 0;
}

export function getWorktreeRestoreMutation(
  sessionId: string,
): Promise<void> | null {
  return restoreMutationTails.get(sessionId) ?? null;
}

export function withWorktreeRestoreMutation<T>(
  sessionId: string,
  mutation: () => Promise<T>,
): Promise<T> {
  restoreMutationVersions.set(sessionId, ++nextRestoreMutationVersion);
  const previous = restoreMutationTails.get(sessionId) ?? Promise.resolve();
  const run = previous.then(mutation, mutation);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  restoreMutationTails.set(sessionId, tail);
  void tail.finally(() => {
    if (restoreMutationTails.get(sessionId) === tail) {
      restoreMutationTails.delete(sessionId);
    }
  });
  return run;
}
