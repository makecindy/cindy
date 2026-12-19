import { useState } from 'react';

export interface TaskShortcut {
  id: string;
  label: string;
  icon: 'desktop' | 'files' | 'screen' | 'gamepad' | 'globe' | 'panel';
  disabled?: boolean;
  disabledReason?: string | null;
  onPress(): void;
}

export function shortcutTestId({ icon, id }: TaskShortcut) {
  if (icon === 'desktop') return 'session.remoteDesktop';
  if (icon === 'files') return 'session.filesButton';
  if (icon === 'screen') return 'session.liveScreen';
  return 'session.shortcut.' + id;
}

interface Recent {
  used: string[];
  available: string[];
}

// Store only IDs, never task callbacks, preview URLs or labels. Keep returning
// to a task predictable without writing a history of plugin use to disk.
const recent = new Map<string, Recent>();

export function headerShortcuts(entries: TaskShortcut[], history?: Recent) {
  const contextual = entries.filter(item => item.icon !== 'desktop' && item.icon !== 'files');
  const fresh = contextual.filter(item => !history?.available.includes(item.id));
  const byId = new Map(entries.map(item => [item.id, item]));
  const used = (history?.used ?? []).map(id => byId.get(id)).filter(item => item && !item.disabled);
  const ranked = [
    used[0], // New arrivals may take one slot, never both after an explicit selection.
    ...fresh,
    ...used.slice(1),
    ...contextual,
    ...entries,
  ];
  const selected = new Set<string>();
  const icons = new Set<TaskShortcut['icon']>();
  for (const entry of ranked) {
    if (!entry || entry.disabled || icons.has(entry.icon)) continue;
    selected.add(entry.id);
    icons.add(entry.icon);
    if (selected.size === 2) break;
  }
  // Keep the original slot positions when both items are still visible.
  return entries.filter(item => selected.has(item.id)).slice(0, 2);
}

export function useTaskShortcuts(scope: string, entries: TaskShortcut[]) {
  const [, refresh] = useState(0);
  const distinct = [...new Map(entries.map(item => [item.id, item])).values()];
  const actions = distinct.map(entry => ({
    ...entry,
    onPress() {
      if (entry.disabled) return;
      const previous = recent.get(scope);
      recent.delete(scope);
      recent.set(scope, {
        used: [entry.id, ...(previous?.used ?? []).filter(id => id !== entry.id)].slice(0, 2),
        available: distinct.map(item => item.id),
      });
      if (recent.size > 100) recent.delete(recent.keys().next().value!);
      refresh(n => n + 1);
      entry.onPress();
    },
  }));
  return { actions, header: headerShortcuts(actions, recent.get(scope)) };
}
