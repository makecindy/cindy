import { useEffect, useRef } from 'react';
import type { UnsentWorkKind } from '../../shared/unsentWork';

type UnsentWorkProbe = () => boolean | Promise<boolean>;

const probes = new Map<UnsentWorkProbe, UnsentWorkKind>();

export function registerUnsentWork(kind: UnsentWorkKind, probe: UnsentWorkProbe): () => void {
  probes.set(probe, kind);
  return () => { probes.delete(probe); };
}

export async function holdUnsentWork<T>(kind: UnsentWorkKind, run: () => Promise<T>): Promise<T> {
  const release = registerUnsentWork(kind, () => true);
  try {
    return await run();
  } finally {
    release();
  }
}

export function useUnsentWork(kind: UnsentWorkKind, unsent: boolean): void {
  const unsentRef = useRef(unsent);
  unsentRef.current = unsent;
  useEffect(() => registerUnsentWork(kind, () => unsentRef.current), [kind]);
}

function runProbes(entries: Iterable<[UnsentWorkProbe, UnsentWorkKind]>): Promise<Array<UnsentWorkKind | null>> {
  return Promise.all([...entries].map(async ([probe, kind]) => {
    try {
      return (await probe()) ? kind : null;
    } catch {
      return kind;
    }
  }));
}

export async function collectUnsentWork(): Promise<UnsentWorkKind[]> {
  const found = await runProbes(probes);
  return [...new Set(found.filter((kind): kind is UnsentWorkKind => kind !== null))];
}

export function installUnsentWorkResponder(): () => void {
  const api = window.electronAPI?.unsentWork;
  if (!api) return () => {};
  const off = api.onRequest((requestId) => {
    void collectUnsentWork().then((kinds) => api.answer(requestId, kinds)).catch(() => {});
  });
  api.notifyReady(true);
  return () => {
    api.notifyReady(false);
    off();
  };
}
