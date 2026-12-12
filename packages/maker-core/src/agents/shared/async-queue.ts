export interface AsyncQueue<T> extends AsyncIterable<T> {
  push(item: T): boolean;
  end(): void;
  clear(): void;
  readonly pending: number;
}

export function createAsyncQueue<T>(): AsyncQueue<T> {
  const items: T[] = [];
  const waiters: Array<(done: boolean) => void> = [];
  let ended = false;

  function push(item: T): boolean {
    if (ended) return false;
    if (waiters.length > 0) {
      items.push(item);
      waiters.shift()!(false);
    } else {
      items.push(item);
    }
    return true;
  }

  function end(): void {
    if (ended) return;
    ended = true;
    while (waiters.length > 0) {
      waiters.shift()!(true);
    }
  }

  function clear(): void {
    items.length = 0;
  }

  async function* iterate(): AsyncGenerator<T> {
    while (true) {
      if (items.length > 0) {
        yield items.shift() as T;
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
      return items.length;
    },
    [Symbol.asyncIterator]: () => iterate(),
  };
}
