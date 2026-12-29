import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { normalizeGhostCardTaskShortcut, type GhostCardTaskShortcut } from '@cindy/maker-shared/ghost-card-action';
import { canOfferGhostCardTaskShortcut, GHOST_CARD_CONTEXTUAL_ACTION_ATTRS } from '@cindy/maker-shared/ghost-card-form';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { GHOST_CARD_ACTION_ID_RE } from '../../shared/ghost';
import { installedGhostStoragePart } from '../../shared/pluginIdentity';
import { getGhostCardSnapshot, retainLocalCardSession, subscribeGhostCards, type GhostCardEntry } from './ghostCardStore';
import { TASK_SHORTCUT_LIMIT, taskShortcutLabel, type LocalTaskShortcut, type TaskShortcuts } from './taskShortcuts';
import { useInstalledGhosts } from './useInstalledGhosts';

interface CardShortcut {
  actionId: string;
  label: string;
  icon: GhostCardTaskShortcut['icon'];
}

const parsed = new WeakMap<object, CardShortcut | null>();
const noSubscription = () => () => {};

export function readCardTaskShortcut(html: string): CardShortcut | null {
  if (!canOfferGhostCardTaskShortcut(html)) return null;
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const actionId = (el: Element) => el.getAttribute('data-ghost-action') ?? '';
  const actions = [...doc.querySelectorAll('[data-ghost-action]')]
    .filter(el => GHOST_CARD_ACTION_ID_RE.test(actionId(el)))
    .slice(0, 64);
  for (const el of actions) {
    if (el.localName !== 'button' || el.hasAttribute('disabled') || el.getAttribute('data-ghost-link') ||
        GHOST_CARD_CONTEXTUAL_ACTION_ATTRS.some(name => el.hasAttribute(name))) continue;
    const shortcut = normalizeGhostCardTaskShortcut(
      el.getAttribute('data-ghost-task-shortcut'), el.getAttribute('data-ghost-task-shortcut-title'));
    const id = actionId(el);
    if (!shortcut || actions.some(other => other !== el && actionId(other) === id)) continue;
    const label = (el.getAttribute('aria-label') ?? el.textContent ?? '').trim();
    return { actionId: id, icon: shortcut.icon, label: taskShortcutLabel(label || id, shortcut) };
  }
  return null;
}

function listShortcuts(sessionId: string, plugins: ReadonlySet<string>): LocalTaskShortcut[] {
  const items: LocalTaskShortcut[] = [];
  const candidates: Array<[string, Extract<GhostCardEntry, { status: 'ready' }>]> = [];
  for (const [callId, entry] of getGhostCardSnapshot().byCallId) {
    if (entry.status !== 'ready' || entry.remote || entry.sessionId !== sessionId || !plugins.has(entry.ghostId)) continue;
    candidates.push([callId, entry]);
  }
  candidates.reverse().sort(([, a], [, b]) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  for (const [callId, entry] of candidates) {
    let shortcut = parsed.get(entry);
    if (shortcut === undefined) {
      shortcut = readCardTaskShortcut(entry.html);
      parsed.set(entry, shortcut);
    }
    if (!shortcut) continue;
    items.push({ deviceId: null, sessionId, pluginId: entry.ghostId, callId, ...shortcut });
    if (items.length >= TASK_SHORTCUT_LIMIT) break;
  }
  return items;
}

export function useLocalTaskShortcuts(sessionId: string | null): TaskShortcuts | undefined {
  const owner = useSyncExternalStore(subscribeDataOwnerGeneration, getDataOwnerGeneration);
  const enabled = !!(owner.dataOwnerId && sessionId);
  const ghosts = useInstalledGhosts(enabled);
  const plugins = useMemo(() => new Set(ghosts
    .filter(ghost => ghost.enabled && ghost.approval?.state === 'approved' && ghost.manifest.card)
    .map(installedGhostStoragePart)), [ghosts]);
  const read = useCallback(
    () => enabled && sessionId ? JSON.stringify(listShortcuts(sessionId, plugins)) : '[]',
    [enabled, sessionId, plugins],
  );
  const encoded = useSyncExternalStore(enabled ? subscribeGhostCards : noSubscription, read);
  const scope = useMemo(() => ({ owner, sessionId }), [owner, sessionId]);
  const mounted = useRef<{ scope: typeof scope; signal: AbortSignal } | null>(null);

  useEffect(() => {
    if (!enabled || !sessionId) return;
    const lifetime = new AbortController();
    mounted.current = { scope, signal: lifetime.signal };
    const release = retainLocalCardSession(sessionId);
    return () => {
      mounted.current = null;
      lifetime.abort();
      release();
    };
  }, [enabled, sessionId, scope]);

  return useMemo(() => {
    const items = JSON.parse(encoded) as LocalTaskShortcut[];
    return items.length
      ? {
        items,
        isCurrent: () => mounted.current?.scope === scope && isDataOwnerGenerationCurrent(scope.owner),
        localScopeSignal: () => mounted.current?.scope === scope ? mounted.current.signal : undefined,
      }
      : undefined;
  }, [encoded, scope]);
}
