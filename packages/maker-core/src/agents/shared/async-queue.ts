/**
 * 单消费者 async queue —— 多生产者 push + 单次 end()。
 *
 * 同一个算法在 vendor/codex/sessionWrapper.ts 和 maker-host/agents/async-queue.ts
 * 都用过，搬到 maker-core/agents/shared/ 让 Claude / Codex agent 共用。
 */

import { engineObservationEnabled, observationId, observeEngineEvent, observedMeasurement, currentEngineObservationContext } from '../../observability.js';

export interface AsyncQueue<T> extends AsyncIterable<T> {
  push(item: T): boolean;
  end(): void;
  /** 丢弃尚未被消费者取走的排队项,不结束队列。用于用户主动 Stop 时取消 queued turn。 */
  clear(): void;
  /** 未被消费者取走的排队项数量。0 = 空; >0 = 消费者拿完当前 item 后立即有下一个。 */
  readonly pending: number;
}

export function createAsyncQueue<T>(): AsyncQueue<T> {
  const collectionOwner = currentEngineObservationContext();
  const items: T[] = [];
  const waiters: Array<(done: boolean) => void> = [];
  let ended = false;
  let queueId: string | undefined;
  let produced = 0;
  let consumed = 0;
  let removed = 0;
  let batchProduced = 0;
  let batchConsumed = 0;
  let maxDepth = 0;
  let maxAge = 0;
  let sampledAges = 0;
  let unmeasuredAges = 0;
  const timestamps = new Map<number, number>();
  function observe(phase: string, force = false): void {
    if (!engineObservationEnabled('queue.batch', collectionOwner)) return;
    queueId ??= observationId();
    if (!force && batchProduced + batchConsumed < 128) return;
    observeEngineEvent('queue.batch', 'D07', 'maker-core.async-queue',
      { queueId, phase, producedSequence: produced, consumedSequence: consumed, removedSequence: removed,
        batchSize: batchProduced + batchConsumed },
      [observedMeasurement('enqueue', batchProduced, 'count'), observedMeasurement('dequeue', batchConsumed, 'count'),
        observedMeasurement('depth', items.length, 'count'), observedMeasurement('maxDepth', maxDepth, 'count'),
        observedMeasurement('maxSampledAge', sampledAges ? maxAge : null, 'ms', 'no-sampled-dequeue'),
        observedMeasurement('ageSamples', sampledAges, 'count'), observedMeasurement('ageUnavailable', unmeasuredAges, 'count')], collectionOwner);
    batchProduced = batchConsumed = maxAge = sampledAges = unmeasuredAges = 0;
    maxDepth = items.length;
  }

  function push(item: T): boolean {
    if (ended) return false;
    produced++;
    if (engineObservationEnabled('queue.batch', collectionOwner)) {
      batchProduced++;
      if (timestamps.size < 1024) timestamps.set(produced, performance.now());
      maxDepth = Math.max(maxDepth, items.length + 1);
    }
    if (waiters.length > 0) {
      items.push(item);
      waiters.shift()!(false);
    } else {
      items.push(item);
    }
    observe('enqueue');
    return true;
  }

  function end(): void {
    if (ended) return;
    ended = true;
    observe('end', true);
    while (waiters.length > 0) {
      waiters.shift()!(true);
    }
  }

  function clear(): void {
    if (engineObservationEnabled('queue.clear', collectionOwner)) {
      observeEngineEvent('queue.clear', 'D07', 'maker-core.async-queue', { queueId: queueId ??= observationId() },
        [observedMeasurement('discarded', items.length, 'count')], collectionOwner);
    }
    removed += items.length;
    timestamps.clear();
    items.length = 0;
    observe('clear', true);
  }

  async function* iterate(): AsyncGenerator<T> {
    while (true) {
      if (items.length > 0) {
        const item = items.shift() as T;
        consumed++;
        const seq = ++removed;
        if (engineObservationEnabled('queue.batch', collectionOwner)) {
          batchConsumed++;
          const enqueued = timestamps.get(seq);
          if (enqueued !== undefined) { maxAge = Math.max(maxAge, performance.now() - enqueued); sampledAges++; }
          else unmeasuredAges++;
        }
        timestamps.delete(seq);
        observe('dequeue', items.length === 0);
        yield item;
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
