import { EventEmitter } from 'node:events';

export interface IM {
  init(requireReady?: boolean): Promise<void>;
  dispose(requireClosed?: boolean): Promise<void>;
  registerIpc(): void;
}

type Channel = IM & { initStrict?(): Promise<void> };

export function createIM(channels: readonly Channel[]): IM {
  let retiring = false;
  let retirement: Promise<void> | undefined;
  async function run(method: 'init' | 'dispose', strict: boolean) {
    if (strict && method === 'init' && channels.some(channel => !channel.initStrict))
      throw new Error('IM_TRANSPORT_START_UNCONFIRMED');
    const results = await Promise.allSettled(channels.map(async channel => {
      if (!strict) return channel[method]();
      if (method === 'init') return channel.initStrict!();
      return channel.dispose(true);
    }));
    if (strict && results.some(result => result.status === 'rejected')) {
      throw new Error(method === 'init' ? 'IM_TRANSPORT_START_UNCONFIRMED' : 'IM_TRANSPORT_CLOSE_UNCONFIRMED');
    }
  }
  return {
    init: (strict = false) => retiring ? Promise.reject(new Error('IM_TRANSPORT_RETIRING')) : run('init', strict),
    dispose(strict = false) {
      if (retirement) return retirement;
      if (!strict && !retiring) return run('dispose', false);
      retiring = true;
      retirement = run('dispose', true).then(() => { retiring = false; }).finally(() => { retirement = undefined; });
      return retirement;
    },
    registerIpc: () => {
      for (const c of channels) c.registerIpc();
    },
  };
}

export interface DrainableClient {
  disconnect(): void;
  disconnectAndWait?(): Promise<void>;
}

export class TransportDrain {
  private readonly tasks = new Set<Promise<unknown>>();
  private readonly closing = new Map<DrainableClient, Promise<boolean> | null>();
  private missingReceipt = false;
  private stop?: Promise<void>;
  private state: 'active' | 'stopping' | 'closed' = 'active';
  strict = false;

  start(strict: boolean) {
    if (this.state === 'stopping') throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
    this.strict = strict || (this.strict && this.state === 'active');
    this.state = 'active';
  }

  assertActive() {
    if (this.state !== 'active') throw new Error('IM_TRANSPORT_RETIRING');
  }

  track<T>(task: Promise<T>): Promise<T> {
    this.tasks.add(task);
    const done = () => { this.tasks.delete(task); };
    void task.then(done, done);
    return task;
  }

  retire(client: DrainableClient) {
    if (!client.disconnectAndWait) {
      this.missingReceipt = true;
      client.disconnect();
      return;
    }
    void this.close(client);
  }

  private close(client: DrainableClient) {
    const pending = this.closing.get(client);
    if (pending) return pending;
    const result = Promise.withResolvers<boolean>();
    this.closing.set(client, result.promise);
    void (async () => {
      const receipt = client.disconnectAndWait?.();
      if (!receipt || typeof receipt.then !== 'function') throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
      await receipt;
    })().then(() => {
      this.closing.delete(client);
      result.resolve(true);
    }, () => {
      this.closing.set(client, null);
      result.resolve(false);
    });
    return result.promise;
  }

  async waitForPrevious(activeClient?: DrainableClient | null) {
    if (activeClient) throw new Error('IM_TRANSPORT_START_UNCONFIRMED');
    const results = await Promise.all([...this.closing.keys()].map(client => this.close(client)));
    if (this.missingReceipt || results.includes(false))
      throw new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED');
  }

  finish(freeze: () => void): Promise<void> {
    if (this.stop) return this.stop;
    this.state = 'stopping';
    const result = Promise.withResolvers<void>();
    this.stop = result.promise;
    void (async () => {
      freeze();
      await this.waitForPrevious();
      while (this.tasks.size) await Promise.allSettled([...this.tasks]);
      await this.waitForPrevious();
      this.state = 'closed';
    })().then(result.resolve, result.reject);
    const done = () => { this.stop = undefined; };
    void result.promise.then(done, done);
    return result.promise;
  }
}

export function socketClosed(socket: unknown): Promise<void> {
  if (!(socket instanceof EventEmitter) || !('readyState' in socket) || typeof socket.readyState !== 'number')
    return Promise.reject(new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED'));
  if (socket.readyState === 3) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const done = () => { clearTimeout(timeout); resolve(); };
    const timeout = setTimeout(() => {
      socket.off('close', done);
      reject(new Error('IM_TRANSPORT_CLOSE_UNCONFIRMED'));
    }, 15_000);
    timeout.unref();
    socket.once('close', done);
  });
}
