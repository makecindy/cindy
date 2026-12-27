export function createPluginPagePoll(
  live: () => boolean,
  read: () => Promise<void>,
) {
  let running: object | undefined;
  let pending = false,
    closed = false,
    expedited = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function pause() {
    running = undefined;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    pending = false;
    expedited = false;
  }
  function schedule(ms: number) {
    if (closed || !live()) return;
    if (timer !== undefined && expedited) return;
    if (timer !== undefined) clearTimeout(timer);
    expedited = ms === 60;
    timer = setTimeout(() => {
      timer = undefined;
      expedited = false;
      void start();
    }, ms);
  }
  async function start() {
    if (closed || !live()) return;
    if (running) {
      pending = true;
      return;
    }
    pause();
    const run = {};
    running = run;
    try {
      await read();
    } finally {
      if (running === run) {
        running = undefined;
        const delay = pending ? 60 : 1000;
        pending = false;
        schedule(delay);
      }
    }
  }
  return {
    ready: () => {
      void start();
    },
    posted() {
      if (closed || !live()) return;
      if (running) pending = true;
      else schedule(60);
    },
    pause,
    dispose() {
      closed = true;
      pause();
    },
  };
}
