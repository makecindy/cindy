export function streaming(env, signal) {
  if (env.subscribe && env.fresh) return env;
  const listeners = new Set();
  const closedError = Error("STREAM_CLOSED");
  let tail = Promise.resolve();
  let timer, closing, failure, pendingFailure, polling, pauses = 0, seq = 0;

  function check() {
    signal.throwIfAborted();
    if (closing) throw closedError;
    if (failure) {
      pendingFailure = false;
      throw failure;
    }
  }

  function enqueue(task, background = false) {
    const result = tail.then(async () => {
      check();
      try {
        const value = await task();
        check();
        return value;
      } catch (error) {
        if (error !== closedError && !signal.aborted) {
          failure = error;
          pendingFailure = background;
        }
        throw error;
      }
    });
    tail = result.then(() => {}, () => {});
    return result;
  }

  function schedule(immediate = false) {
    if (pauses || polling || timer || closing || signal.aborted || failure || !listeners.size) return;
    timer = setTimeout(() => {
      timer = undefined;
      const sample = {};
      polling = sample;
      const next = () => {
        polling = undefined;
        schedule();
      };
      sample.result = enqueue(async () => {
        if (pauses || !listeners.size) return;
        sample.at = performance.now();
        const frame = await env.capture();
        check();
        if (!pauses) {
          const event = { frame, at: sample.at, seq: ++seq };
          for (const listener of listeners) listener(event);
        }
        return frame;
      }, true);
      sample.tail = tail;
      sample.result.then(next, next);
    }, seq && !immediate ? 16 : 0);
  }

  function cancelTimer() {
    clearTimeout(timer);
    timer = undefined;
  }
  function stop() {
    cancelTimer();
    listeners.clear();
  }
  signal.addEventListener("abort", stop, { once: true });
  const capture = () => enqueue(() => env.capture());
  const result = {
    ...env,
    get readOnly() { return env.readOnly; },
    get generation() { return env.generation; },
    capture,
    fresh: capture,
    frameAfter(since) {
      if (!pauses && polling?.at > since && polling.tail === tail)
        return polling.result.finally(check);
      return capture();
    },
    pauseFrames() {
      check();
      pauses++;
      cancelTimer();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        pauses--;
        if (pauses === 0) schedule(true);
      };
    },
    subscribe(fn) {
      check();
      listeners.add(fn);
      schedule();
      return () => {
        listeners.delete(fn);
        if (!listeners.size) stop();
      };
    },
    close() {
      if (!closing) {
        signal.removeEventListener("abort", stop);
        stop();
        closing = tail.then(async () => {
          await env.close();
          if (pendingFailure) throw failure;
        });
      }
      return closing;
    },
  };
  for (const name of ["click", "key", "drag", "scroll"]) {
    if (typeof env[name] === "function")
      result[name] = (...args) => enqueue(() => env[name](...args));
  }
  Object.defineProperty(result, "readOnly", { get: () => env.readOnly });
  return result;
}
