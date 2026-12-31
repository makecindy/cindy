import { useEffect, useRef } from 'react';
import {
  UNSENT_WORK_WINDOW_TIMEOUT_MS,
  WINDOW_NOT_RESPONDING,
  type UnsentWork,
  type UnsentWorkKind,
} from '../../shared/unsentWork';

type UnsentWorkProbe = () => boolean | Promise<boolean>;
const probes = new Map<UnsentWorkProbe, UnsentWorkKind>();
const MAX_COLLECT_PASSES = 20;
const TIMED_OUT = Symbol('unsent-work-timeout');

function isPromiseLike(value: unknown): value is PromiseLike<boolean> {
  return (typeof value === 'object' || typeof value === 'function')
    && value !== null
    && typeof (value as PromiseLike<boolean>).then === 'function';
}

async function waitWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | typeof TIMED_OUT> {
  if (timeoutMs <= 0) return TIMED_OUT;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof TIMED_OUT>((resolve) => {
        timer = setTimeout(() => resolve(TIMED_OUT), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function registerUnsentWork(kind: UnsentWorkKind, probe: UnsentWorkProbe): () => void {
  probes.set(probe, kind);
  return () => { probes.delete(probe); };
}

export async function holdUnsentWork<T>(kind: UnsentWorkKind, run: () => Promise<T>): Promise<T> {
  const release = registerUnsentWork(kind, () => true);
  try { return await run(); } finally { release(); }
}

export function useUnsentWork(kind: UnsentWorkKind, unsent: boolean): void {
  const ref = useRef(unsent);
  ref.current = unsent;
  useEffect(() => registerUnsentWork(kind, () => ref.current), [kind]);
}

export async function collectUnsentWork(timeoutMs = UNSENT_WORK_WINDOW_TIMEOUT_MS): Promise<UnsentWork[]> {
  const deadline = Date.now() + timeoutMs;
  for (let pass = 0; pass < MAX_COLLECT_PASSES; pass += 1) {
    const found = new Set<UnsentWorkKind>();
    const pending: Array<Promise<UnsentWorkKind | null>> = [];
    for (const [probe, kind] of [...probes]) {
      try {
        const result = probe();
        if (isPromiseLike(result)) {
          pending.push(Promise.resolve(result).then((dirty) => (dirty ? kind : null), () => kind));
        } else if (result) {
          found.add(kind);
        }
      } catch {
        found.add(kind);
      }
    }
    if (pending.length === 0) return [...found];
    const settled = await waitWithin(Promise.all(pending), deadline - Date.now());
    if (settled === TIMED_OUT) return [WINDOW_NOT_RESPONDING];
    for (const kind of settled) {
      if (kind !== null) found.add(kind);
    }
    if (found.size > 0) return [...found];
    if (Date.now() >= deadline) return [WINDOW_NOT_RESPONDING];
  }
  return [WINDOW_NOT_RESPONDING];
}

export function installUnsentWorkResponder(): () => void {
  const api = window.electronAPI?.unsentWork;
  if (!api) return () => {};
  const off = api.onRequest((id) => {
    void collectUnsentWork().then((kinds) => {
      const reported = kinds.filter((kind): kind is UnsentWorkKind => kind !== WINDOW_NOT_RESPONDING);
      if (reported.length === kinds.length) return api.answer(id, reported);
    }).catch(() => {});
  });
  api.notifyReady(true);
  return () => { api.notifyReady(false); off(); };
}
