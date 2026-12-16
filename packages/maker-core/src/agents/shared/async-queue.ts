export interface AsyncQueue<T> extends AsyncIterable<T> {
  push(item: T): boolean;
  end(): void;
  clear(): void;
  readonly pending: number;
}

const QUEUE_COMPACT_THRESHOLD = 64;

export function createAsyncQueue<T>(): AsyncQueue<T> {
  let items: Array<T | undefined> = [];
  let itemHead = 0;
  let waiters: Array<((done: boolean) => void) | undefined> = [];
  let waiterHead = 0;
  let ended = false;

  function shiftWaiter(): ((done: boolean) => void) | undefined {
    if (waiterHead >= waiters.length) return undefined;
    const waiter = waiters[waiterHead];
    waiters[waiterHead] = undefined;
    waiterHead += 1;
    if (waiterHead >= waiters.length) {
      waiters.length = 0;
      waiterHead = 0;
    } else if (waiterHead >= QUEUE_COMPACT_THRESHOLD && waiterHead * 2 >= waiters.length) {
      waiters = waiters.slice(waiterHead);
      waiterHead = 0;
    }
    return waiter;
  }

  function shiftItem(): T {
    const item = items[itemHead] as T;
    items[itemHead] = undefined;
    itemHead += 1;
    if (itemHead >= items.length) {
      items.length = 0;
      itemHead = 0;
    } else if (itemHead >= QUEUE_COMPACT_THRESHOLD && itemHead * 2 >= items.length) {
      items = items.slice(itemHead);
      itemHead = 0;
    }
    return item;
  }

  function push(item: T): boolean {
    if (ended) return false;
    items.push(item);
    const waiter = shiftWaiter();
    if (waiter) waiter(false);
    return true;
  }

  function end(): void {
    if (ended) return;
    ended = true;
    while (waiterHead < waiters.length) {
      const waiter = shiftWaiter();
      if (waiter) waiter(true);
    }
  }

  function clear(): void {
    items.length = 0;
    itemHead = 0;
  }

  async function* iterate(): AsyncGenerator<T> {
    while (true) {
      if (itemHead < items.length) {
        yield shiftItem();
      } else if (ended) {
        return;
      } else {
        await new Promise<boolean>((resolve) => {
          waiters.push(resolve);
        });
      }
    }
  }

  return {
    push,
    end,
    clear,
    get pending() {
      return items.length - itemHead;
    },
    [Symbol.asyncIterator]: () => iterate(),
  };
}
