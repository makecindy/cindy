export interface SerializedConnectionLifecycle {
  start(): void;
  stop(reason?: string): Promise<void>;
  runWhileStarted<T>(operation: () => Promise<T>): Promise<T>;
  isStarted(): boolean;
}

export interface SerializedConnectionLifecycleDeps {
  startConnection(): Promise<void>;
  beforeStopConnection?(): Promise<void>;
  stopConnection(reason?: string): Promise<void>;
  onStartError(error: unknown): void;
}

export function createSerializedConnectionLifecycle(
  deps: SerializedConnectionLifecycleDeps,
): SerializedConnectionLifecycle {
  let started = false;
  let needsStop = false;
  let generation = 0;
  let tail = Promise.resolve();

  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const current = tail.catch(() => undefined).then(operation);
    tail = current.then(
      () => undefined,
      () => undefined,
    );
    return current;
  };

  return {
    start(): void {
      if (started) return;
      started = true;
      needsStop = true;
      const requestedGeneration = ++generation;
      const operation = enqueue(async () => {
        if (!started || generation !== requestedGeneration) return;
        await deps.startConnection();
      });
      void operation.catch((error) => {
        if (generation === requestedGeneration) started = false;
        deps.onStartError(error);
      });
    },

    async stop(reason?: string): Promise<void> {
      const shouldStopConnection = needsStop;
      started = false;
      needsStop = false;
      generation += 1;
      await enqueue(async () => {
        if (!shouldStopConnection) return;
        try {
          await deps.beforeStopConnection?.();
        } finally {
          await deps.stopConnection(reason);
        }
      });
    },

    runWhileStarted<T>(operation: () => Promise<T>): Promise<T> {
      if (!started) {
        return Promise.reject(new Error('[IM_NOT_READY] IM connection is not active'));
      }
      const requestedGeneration = generation;
      return enqueue(async () => {
        if (!started || generation !== requestedGeneration) {
          throw new Error('[IM_NOT_READY] IM connection stopped before operation ran');
        }
        return operation();
      });
    },

    isStarted(): boolean {
      return started;
    },
  };
}
