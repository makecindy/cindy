import type { MainListEntry } from './mainListModel';

export function applyProjectOrderHold(entries: MainListEntry[], heldKeys?: readonly string[]): MainListEntry[] {
  if (!heldKeys?.length) return entries;
  const projects = new Map(entries.flatMap(entry =>
    entry.kind === 'project' ? [[entry.project.projectKey, entry] as const] : [],
  ));
  const held = heldKeys.flatMap(key => projects.get(key) ?? []);
  const keys = new Set(heldKeys);
  let index = 0;
  return entries.map(entry => entry.kind === 'project' && keys.has(entry.project.projectKey)
    ? held[index++]
    : entry);
}

type Listener = {
  archive: (rowKey: string) => (() => void) | undefined;
  select: (projectKey: string | null) => void;
};

const listeners = new Set<Listener>();

export function subscribeProjectOrderHold(listener: Listener) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function holdProjectOrderForArchive(rowKey: string) {
  const rollbacks = Array.from(listeners, listener => listener.archive(rowKey));
  return () => rollbacks.forEach(rollback => rollback?.());
}

export function selectDraftProject(projectKey: string | null) {
  for (const listener of listeners) listener.select(projectKey);
}
