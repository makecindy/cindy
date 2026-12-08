import { addAbortListener } from 'node:events';

export class SharedRead {
  private readonly controller = new AbortController();
  private waiters = 0;

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  wait<T>(task: Promise<T>, signal?: AbortSignal): Promise<T> {
    this.waiters++;
    return new Promise<T>((resolve, reject) => {
      let attached = true;
      const listener = signal && addAbortListener(signal, () => {
        if (!release()) return;
        if (this.waiters === 0) this.controller.abort(signal.reason);
        reject(signal.reason);
      });
      const release = () => {
        if (!attached) return false;
        attached = false;
        this.waiters--;
        listener?.[Symbol.dispose]();
        return true;
      };
      void task.then(value => {
        if (release()) resolve(value);
      }, error => {
        if (release()) reject(error);
      });
    });
  }
}
