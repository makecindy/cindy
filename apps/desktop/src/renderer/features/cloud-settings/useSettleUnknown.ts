import { useCallback, useEffect, useRef, useState } from 'react';
import { isForeground } from './foreground';

export const SETTLE_DELAYS_MS = {
  power: [2_000, 4_000, 8_000, 16_000, 30_000],
  claim: [2_000, 4_000, 8_000, 16_000, 30_000],
  upgrade: [2_000, 4_000, 8_000, 16_000, 30_000, 30_000],
  policy: [1_000, 2_000, 4_000, 8_000, 15_000],
  authorization: [2_000, 4_000, 8_000, 16_000, 30_000],
} as const;

export type SettleVerdict = 'done' | 'notDone' | 'pending';
export type SettleState = 'checking' | 'unreadable';

export function useSettleUnknown<C>({
  check,
  delays,
  until,
  canSettle,
  onSettled,
  onUnreadable,
}: {
  check(context: C, manual: boolean): Promise<SettleVerdict>;
  delays: readonly number[];
  until?(context: C): number | undefined;
  canSettle?(verdict: 'done' | 'notDone', context: C): boolean;
  onSettled(verdict: 'done' | 'notDone', context: C): void;
  onUnreadable?(context: C): void;
}) {
  const [state, setState] = useState<SettleState>();
  const [context, setContext] = useState<C>();
  const run = useRef(0);
  const latest = useRef({ check, until, canSettle, onSettled, onUnreadable });
  latest.current = { check, until, canSettle, onSettled, onUnreadable };
  useEffect(
    () => () => {
      run.current++;
    },
    [],
  );
  const read = async (id: number, value: C, manual = false) => {
    try {
      const verdict = await latest.current.check(value, manual);
      if (id !== run.current) return true;
      if (verdict === 'pending' || latest.current.canSettle?.(verdict, value) === false) return false;
      run.current++;
      setState(undefined);
      setContext(undefined);
      latest.current.onSettled(verdict, value);
      return true;
    } catch {
      return id !== run.current;
    }
  };
  const wait = (id: number, ms: number) =>
    new Promise<boolean>((resolve) => setTimeout(() => resolve(id === run.current), ms));
  const start = useCallback(async (value: C) => {
    const id = ++run.current;
    setContext(value);
    setState('checking');
    for (let attempt = 0; ; attempt++) {
      const deadline = latest.current.until?.(value);
      const delay =
        attempt < delays.length
          ? delays[attempt]!
          : deadline !== undefined && Date.now() < deadline
            ? delays[delays.length - 1]!
            : undefined;
      if (delay === undefined) break;
      if (!(await wait(id, delay))) return;
      while (!isForeground()) if (!(await wait(id, 1_000))) return;
      if (await read(id, value)) return;
    }
    if (id === run.current) {
      setState('unreadable');
      latest.current.onUnreadable?.(value);
    }
  }, [delays]);
  const reload = useCallback(async () => {
    if (state !== 'unreadable' || context === undefined) return;
    const id = ++run.current;
    setState('checking');
    if (!(await read(id, context, true)) && id === run.current) setState('unreadable');
  }, [state, context]);
  const stop = useCallback(() => {
    run.current++;
    setState(undefined);
    setContext(undefined);
  }, []);
  return { state, context, start, reload, stop };
}

export type KeyedSettle<C> = { state: SettleState; context: C };

export function useSettleUnknownByKey<C>({
  keyOf,
  check,
  delays,
  onSettled,
}: {
  keyOf(context: C): string;
  check(context: C): Promise<SettleVerdict>;
  delays: readonly number[];
  onSettled(verdict: 'done' | 'notDone', context: C): void;
}) {
  const [entries, setEntries] = useState<ReadonlyMap<string, KeyedSettle<C>>>(() => new Map());
  const entriesRef = useRef(entries);
  entriesRef.current = entries;
  const runs = useRef(new Map<string, number>());
  const counter = useRef(0);
  const alive = useRef(true);
  const latest = useRef({ keyOf, check, onSettled });
  latest.current = { keyOf, check, onSettled };
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      runs.current.clear();
    };
  }, []);
  const current = (key: string, id: number) => alive.current && runs.current.get(key) === id;
  const put = (key: string, entry?: KeyedSettle<C>) =>
    setEntries((before) => {
      const next = new Map(before);
      if (entry) next.set(key, entry);
      else next.delete(key);
      return next;
    });
  const read = async (key: string, id: number, value: C) => {
    try {
      const verdict = await latest.current.check(value);
      if (!current(key, id)) return true;
      if (verdict === 'pending') return false;
      runs.current.delete(key);
      put(key);
      latest.current.onSettled(verdict, value);
      return true;
    } catch {
      return !current(key, id);
    }
  };
  const wait = (key: string, id: number, ms: number) =>
    new Promise<boolean>((resolve) => setTimeout(() => resolve(current(key, id)), ms));
  const start = useCallback(
    async (value: C) => {
      const key = latest.current.keyOf(value);
      const id = ++counter.current;
      runs.current.set(key, id);
      put(key, { state: 'checking', context: value });
      for (const delay of delays) {
        if (!(await wait(key, id, delay))) return;
        while (!isForeground()) if (!(await wait(key, id, 1_000))) return;
        if (await read(key, id, value)) return;
      }
      if (current(key, id)) put(key, { state: 'unreadable', context: value });
    },
    [delays],
  );
  const reload = useCallback(async (key: string) => {
    const entry = entriesRef.current.get(key);
    if (entry?.state !== 'unreadable') return;
    const id = ++counter.current;
    runs.current.set(key, id);
    put(key, { state: 'checking', context: entry.context });
    if (!(await read(key, id, entry.context)) && current(key, id))
      put(key, { state: 'unreadable', context: entry.context });
  }, []);
  const stop = useCallback((key: string) => {
    runs.current.delete(key);
    put(key);
  }, []);
  return { entries, start, reload, stop };
}
