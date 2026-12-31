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
  try { return await run(); } finally { release(); }
}

export function useUnsentWork(kind: UnsentWorkKind, unsent: boolean): void {
  const ref = useRef(unsent);
  ref.current = unsent;
  useEffect(() => registerUnsentWork(kind, () => ref.current), [kind]);
}

export async function collectUnsentWork(): Promise<UnsentWorkKind[]> {
  const found = await Promise.all([...probes].map(async ([probe, kind]) => {
    try { return (await probe()) ? kind : null; } catch { return kind; }
  }));
  return [...new Set(found.filter((kind): kind is UnsentWorkKind => kind !== null))];
}

export function installUnsentWorkResponder(): () => void {
  const api = window.electronAPI?.unsentWork;
  if (!api) return () => {};
  const off = api.onRequest((id) => { void collectUnsentWork().then((kinds) => api.answer(id, kinds)).catch(() => {}); });
  api.notifyReady(true);
  return () => { api.notifyReady(false); off(); };
}
