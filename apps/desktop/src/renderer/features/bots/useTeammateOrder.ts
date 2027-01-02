import { useEffect, useState, useSyncExternalStore, type DragEvent } from 'react';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, type DataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { readSidebarOwnerStorage, writeSidebarOwnerStorage } from '@/lib/sidebarOwnerStorage';

const KEY = 'sidebar.teammateOrder.v1';
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  window.addEventListener('storage', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', listener);
  };
}

type Chat = { orderKey: string; pinned: boolean; pinUnknown?: boolean; botKey?: string; orderDevice?: string | null };
type TemporaryKeys = Map<string, string | null>;
type Order = { pinned: string[]; regular: string[] };
type Gesture = {
  source: string;
  start: number;
  owner: DataOwnerGeneration;
  snapshot: Order;
  list: Element;
  stored: string | null;
};

function parse(raw: string | null): Order | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (![value?.pinned, value?.regular].every(keys => Array.isArray(keys) && keys.every(key => typeof key === 'string'))) return null;
    return { pinned: [...new Set<string>(value.pinned)], regular: [...new Set<string>(value.regular)] };
  } catch {
    return null;
  }
}

export function reconcileTeammates(rows: readonly Chat[], previous: Order | null): Order {
  const pinned = new Set(rows.filter(row => row.pinned).map(row => row.orderKey));
  const regular = new Set(rows.filter(row => !row.pinned).map(row => row.orderKey));
  const retainedPins = previous?.pinned.filter(key => !regular.has(key)) ?? [];
  const retainedRows = previous?.regular.filter(key => !pinned.has(key)) ?? [];
  const newlyPinned = [...pinned].filter(key => !retainedPins.includes(key));
  return {
    pinned: [...newlyPinned, ...retainedPins],
    regular: [...new Set([...retainedRows, ...regular])],
  };
}

export function moveTeammate(order: Order, source: string, target: string, after: boolean): Order | null {
  const section = order.pinned.includes(source) ? 'pinned' : 'regular';
  const keys = order[section];
  if (source === target || !keys.includes(source) || !keys.includes(target)) return null;
  const next = keys.filter(key => key !== source);
  next.splice(next.indexOf(target) + Number(after), 0, source);
  return next.every((key, i) => key === keys[i]) ? null : { ...order, [section]: next };
}

function resolveTemporaryKeys(rows: readonly Chat[], previous: Order, temporary: TemporaryKeys): Order {
  const replacements = new Map<string, string>();
  const existing = new Set([...previous.pinned, ...previous.regular]);
  for (const { botKey, orderKey, orderDevice } of rows) {
    if (!botKey || botKey === orderKey || !temporary.has(botKey) || !existing.has(botKey)) continue;
    const device = temporary.get(botKey);
    if (!orderDevice || (device && device !== orderDevice) || rows.some(row => row.orderKey === botKey)) continue;
    replacements.set(botKey, orderKey);
  }
  if (!replacements.size) return previous;
  const update = (keys: string[]) => keys.flatMap(key => {
    const actor = replacements.get(key);
    return actor ? existing.has(actor) ? [] : [actor] : [key];
  });
  return { pinned: update(previous.pinned), regular: update(previous.regular) };
}

export function useTeammateOrder<T extends Chat>(ownerId: string | null, automatic: T[]) {
  const read = () => readSidebarOwnerStorage(KEY, ownerId);
  const stored = useSyncExternalStore(subscribe, read);
  const [temporary, setTemporary] = useState<{ owner: DataOwnerGeneration; keys: TemporaryKeys; value: string } | null>(null);
  const saved = parse(stored);
  const current = temporary && temporary.value === stored && temporary.owner.dataOwnerId === ownerId && isDataOwnerGenerationCurrent(temporary.owner);
  const manual = saved && current
    ? resolveTemporaryKeys(automatic, saved, temporary.keys)
    : saved;
  const [drag, setDrag] = useState<Gesture | null>(null);
  const active = drag && drag.owner.dataOwnerId === ownerId && isDataOwnerGenerationCurrent(drag.owner) && drag.stored === stored ? drag : null;
  const previous = active?.snapshot ?? manual;
  const pinned = new Set(previous?.pinned);
  const resolved = automatic.map(row => row.pinUnknown && pinned.has(row.orderKey) ? { ...row, pinned: true } : row);
  const order = reconcileTeammates(resolved, previous);
  const ranks = new Map([...order.pinned, ...order.regular].map((key, i) => [key, i]));
  const rows = manual || active
    ? resolved.sort((a, b) => ranks.get(a.orderKey)! - ranks.get(b.orderKey)!)
    : automatic;
  const serialized = manual && !active ? JSON.stringify(order) : null;
  const save = (value: string, dropped = false) => {
    if (ownerId && getDataOwnerGeneration().dataOwnerId === ownerId && read() === stored && writeSidebarOwnerStorage(KEY, ownerId, value)) {
      const prior = new Set([...(saved?.pinned ?? []), ...(saved?.regular ?? [])]);
      const keys: TemporaryKeys = new Map();
      for (const row of rows) {
        if (row.botKey !== row.orderKey) continue;
        if (dropped || !prior.has(row.orderKey)) keys.set(row.orderKey, row.orderDevice ?? null);
        else if (current && temporary.keys.has(row.orderKey)) keys.set(row.orderKey, temporary.keys.get(row.orderKey) ?? row.orderDevice ?? null);
      }
      setTemporary(keys.size ? { owner: getDataOwnerGeneration(), keys, value } : null);
      listeners.forEach(listener => listener());
    }
  };
  useEffect(() => {
    if (serialized && serialized !== stored) save(serialized);
  }, [ownerId, serialized, stored]);
  useEffect(() => {
    if (!drag) return;
    const finish = () => setDrag(null);
    const escape = (event: KeyboardEvent) => { if (event.key === 'Escape') finish(); };
    window.addEventListener('dragend', finish, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      window.removeEventListener('dragend', finish, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [drag]);
  function candidate(event: DragEvent<HTMLElement>, row: T) {
    if (!active || active.list !== event.currentTarget.parentElement || !isDataOwnerGenerationCurrent(active.owner)) return null;
    if (!active.snapshot.pinned.includes(row.orderKey) && !active.snapshot.regular.includes(row.orderKey)) return null;
    const source = rows.find(item => item.orderKey === active.source);
    if (!source || source.pinned !== row.pinned || active.snapshot.pinned.includes(active.source) !== row.pinned ||
      active.snapshot.pinned.includes(row.orderKey) !== row.pinned || Math.abs(event.clientY - active.start) < 5) return null;
    const bounds = event.currentTarget.getBoundingClientRect();
    if (!(event.clientY >= bounds.top && event.clientY <= bounds.bottom && bounds.height > 0)) return null;
    const after = event.clientY >= bounds.top + bounds.height / 2;
    const visible = reconcileTeammates(rows, null);
    if (!moveTeammate(visible, active.source, row.orderKey, after)) return null;
    const result = moveTeammate(order, active.source, row.orderKey, after);
    return result && { result, after };
  }
  return {
    rows,
    manual: Boolean(manual),
    reset: () => { setDrag(null); save('null'); setTemporary(null); },
    props: (row: T) => ({
      'data-teammate-order': row.orderKey,
      onDragStart(event: DragEvent<HTMLElement>) {
        const list = event.currentTarget.parentElement;
        const owner = getDataOwnerGeneration();
        if (!list || !ownerId || owner.dataOwnerId !== ownerId || event.defaultPrevented ||
          !(event.target as Element).closest('[data-teammate-drag-source][data-session-dragging="true"]')) return;
        setDrag({ list, source: row.orderKey, start: event.clientY, owner, snapshot: order, stored });
      },
      onDragOver(event: DragEvent<HTMLElement>) {
        const drop = candidate(event, row);
        if (!drop) {
          delete event.currentTarget.dataset.teammateDrop;
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.dataTransfer.dropEffect = 'move';
        event.currentTarget.dataset.teammateDrop = drop.after ? 'after' : 'before';
      },
      onDragLeave(event: DragEvent<HTMLElement>) {
        delete event.currentTarget.dataset.teammateDrop;
      },
      onDrop(event: DragEvent<HTMLElement>) {
        const drop = candidate(event, row);
        delete event.currentTarget.dataset.teammateDrop;
        setDrag(null);
        if (!drop) return;
        event.preventDefault();
        event.stopPropagation();
        save(JSON.stringify(drop.result), true);
      },
      className: active
        ? 'relative before:absolute before:inset-x-2 before:h-px before:bg-[var(--focus-ring)] data-[teammate-drop=before]:before:top-0 data-[teammate-drop=after]:before:bottom-0 before:hidden data-[teammate-drop]:before:block'
        : undefined,
    }),
  };
}
