export interface DeviceLanes {
  run<T>(deviceId: string, task: () => Promise<T>): Promise<T>;
}

export function createDeviceLanes(): DeviceLanes {
  const tails = new Map<string, Promise<unknown>>();
  return {
    run<T>(deviceId: string, task: () => Promise<T>): Promise<T> {
      const previous = tails.get(deviceId);
      const result = previous ? previous.then(task, task) : startNow(task);
      const tail = result.then(
        () => undefined,
        () => undefined,
      );
      tails.set(deviceId, tail);
      void tail.then(() => {
        if (tails.get(deviceId) === tail) tails.delete(deviceId);
      });
      return result;
    },
  };
}

function startNow<T>(task: () => Promise<T>): Promise<T> {
  try {
    return task();
  } catch (error) {
    return Promise.reject(error);
  }
}
