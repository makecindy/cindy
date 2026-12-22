import { sharp } from "./engine.mjs";

async function thumbnail(frame) {
  return sharp(frame, { limitInputPixels: 16777216 })
    .resize(96, 64, { fit: "fill" }).removeAlpha().toColourspace("srgb").raw().toBuffer();
}

function difference(left, right) {
  let sum = 0;
  for (let i = 0; i < left.length; i++) sum += Math.abs(left[i] - right[i]);
  return sum / left.length;
}

export async function videoWindow(driver, sample, signal) {
  if (!sample) return;
  const start = await driver.capture();
  const { width, height } = await sharp(start).metadata();
  async function capture() {
    signal.throwIfAborted();
    const image = await sample(width, height);
    signal.throwIfAborted();
    if (!image) throw Error("WINDOW_CAPTURE_FAILED");
    const meta = await sharp(image, { limitInputPixels: 16777216 }).metadata();
    if (width !== meta.width || height !== meta.height) throw Error("WINDOW_RESIZED");
    return image;
  }
  const initial = await capture().catch(() => undefined);
  signal.throwIfAborted();
  if (!initial || difference(await thumbnail(start), await thumbnail(initial)) > 10) return;
  const listeners = new Set();
  let closing = false, failure, timer, active;
  function check() {
    signal.throwIfAborted();
    if (closing) throw Error("WINDOW_CLOSED");
    if (failure) throw failure;
  }
  function sampleOnce() {
    check();
    if (active) return active;
    const at = performance.now();
    active = capture().then(frame => {
      check();
      for (const fn of listeners) fn({ frame, at });
      return frame;
    }).finally(() => { active = undefined; });
    return active;
  }
  function tick() {
    if (closing || signal.aborted || !listeners.size || failure) return;
    sampleOnce().then(() => {
      if (!closing) timer = setTimeout(tick, 16);
    }, error => { failure = error; });
  }
  async function fresh() {
    check();
    if (active) await active;
    return sampleOnce();
  }
  return {
    ...driver,
    independentVideo: true,
    capture: sampleOnce,
    fresh,
    async confirmInput() {
      check();
      const frame = await driver.capture();
      check();
      const meta = await sharp(frame, { limitInputPixels: 16777216 }).metadata();
      if (width !== meta.width || height !== meta.height) throw Error("WINDOW_RESIZED");
    },
    subscribe(listener) {
      check();
      listeners.add(listener);
      if (listeners.size === 1) tick();
      return () => listeners.delete(listener);
    },
    async close() {
      closing = true;
      clearTimeout(timer);
      listeners.clear();
      await driver.close();
    },
  };
}

export function startLookahead(env, before, since, signal, metrics, predict) {
  const generation = env.generation;
  const controller = new AbortController();
  const cancel = AbortSignal.any([signal, controller.signal]);
  let busy = false, stopped = false, next, previous, started, ended;
  const reference = thumbnail(before);
  const valid = () => !stopped && !cancel.aborted && env.generation === generation;
  async function inspect(event) {
    const image = await thumbnail(event.frame);
    if (!valid()) return;
    if (difference(await reference, image) < 2) {
      previous = undefined;
      return;
    }
    const stable = previous && difference(previous, image) < 0.3;
    previous = image;
    if (!stable || !valid()) return;
    const source = {};
    const result = predict(event.frame, cancel, () => {
      if (!valid()) throw Error("STALE_LOOKAHEAD");
      started = performance.now();
      metrics.parallelInferences++;
    }, source);
    next = { frame: event.frame, at: event.at, generation, result, source };
    result.then(() => { ended = performance.now(); }, () => { ended = performance.now(); });
  }
  const unsubscribe = env.subscribe(event => {
    if (event.at <= since || !valid()) return;
    metrics.duringInput++;
    if (busy || next) return;
    busy = true;
    inspect(event).catch(() => { previous = undefined; }).finally(() => { busy = false; });
  });
  void reference.catch(() => {});
  return (committed, now, delivered) => {
    stopped = true;
    unsubscribe();
    if (started) {
      const until = Math.min(ended ?? now, now);
      metrics.overlapMs += Math.round(Math.max(0, until - started));
      metrics.deliveryOverlapMs += Math.round(Math.max(0, Math.min(delivered ?? until, until) - started));
    }
    if (!committed || generation !== env.generation || !started || cancel.aborted) {
      controller.abort();
      return;
    }
    return next;
  };
}
