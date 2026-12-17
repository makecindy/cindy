type Check = () => void;

function unavailable(): never {
  throw new Error('REMOTE_MEDIA_CACHE_CLEARED');
}

export function createRemoteMediaDrain() {
  let generation = 0;
  let activity = 0;
  const pauses = new Set<object>();
  const pending = new Set<Promise<boolean>>();

  function capture() {
    const initial = generation;
    return () => {
      if (pauses.size || initial !== generation) unavailable();
    };
  }

  async function track<T>(check: Check, run: () => Promise<T>): Promise<T> {
    check();
    if (pauses.size) unavailable();
    const settled = Promise.withResolvers<boolean>();
    activity++;
    pending.add(settled.promise);
    let success = false;
    try {
      const result = await run();
      check();
      success = true;
      return result;
    } finally {
      pending.delete(settled.promise);
      settled.resolve(success);
    }
  }

  function pause() {
    const token = {};
    pauses.add(token);
    generation++;
    const before = [...pending];
    let drained = false;
    function assertDrained() {
      if (!pauses.has(token) || !drained || pending.size) unavailable();
    }
    async function drain() {
      const values = await Promise.all(before);
      if (!values.every(Boolean)) unavailable();
      drained = true;
      assertDrained();
    }
    function release() {
      if (pauses.delete(token)) generation++;
    }
    return Object.assign(release, { drain, assertDrained });
  }

  return { activity: () => activity, generation: () => generation, invalidate: () => { generation++; }, capture, track, pause };
}

export const remoteMediaTraffic = createRemoteMediaDrain();
