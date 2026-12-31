class HarmonyAbortSignal {
  aborted = false;
  reason = undefined;
  #listeners = new Set();

  addEventListener(type, listener) {
    if (type === 'abort' && !this.aborted) this.#listeners.add(listener);
  }

  removeEventListener(type, listener) {
    if (type === 'abort') this.#listeners.delete(listener);
  }

  throwIfAborted() {
    if (this.aborted) throw this.reason;
  }

  static timeout(ms) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(Object.assign(new Error('The operation timed out'), { name: 'TimeoutError' })), ms);
    return controller.signal;
  }

  static abort(signal, reason) {
    if (signal.aborted) return;
    signal.aborted = true;
    signal.reason = reason;
    const listeners = [...signal.#listeners];
    signal.#listeners.clear();
    for (const listener of listeners) listener.call(signal, { type: 'abort', target: signal });
  }
}

export const AbortSignal = HarmonyAbortSignal;

export class AbortController {
  signal = new HarmonyAbortSignal();

  abort(reason = Object.assign(new Error('This operation was aborted'), { name: 'AbortError' })) {
    HarmonyAbortSignal.abort(this.signal, reason);
  }
}
