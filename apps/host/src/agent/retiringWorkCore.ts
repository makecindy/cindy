export interface RetiringWork {
  current(): number | null;
  admits(generation: number): boolean;
  track(work: Promise<unknown>): void;
  open(): void;
  drain(): Promise<void>;
}

export function createRetiringWork(): RetiringWork {
  let generation = 0;
  let sealed = false;
  const inFlight = new Set<Promise<unknown>>();
  return {
    current: () => sealed ? null : generation,
    admits: candidate => !sealed && candidate === generation,
    track(work) {
      if (sealed) throw new Error('Retired work cannot start');
      inFlight.add(work);
      const settle = () => { inFlight.delete(work); };
      work.then(settle, settle);
    },
    open() {
      if (!sealed) return;
      sealed = false;
      generation++;
    },
    async drain() {
      sealed = true;
      await Promise.allSettled([...inFlight]);
    },
  };
}
