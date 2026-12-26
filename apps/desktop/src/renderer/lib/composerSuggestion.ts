import {
  AT_MENTION_SEARCH_RESULT_LIMIT,
  resourceSearchKeys,
  scoreAtResourceItem,
  type AtResourceItem,
} from './atResourceService';
import { normalizeSearchText } from '@cindy/maker-shared/search-text';

export type ComposerSuggestionActionId =
  | 'retry-plugins'
  | 'attach-files'
  | 'capture-screenshot'
  | 'draw-sketch'
  | 'new-goal'
  | 'plan-mode'
  | 'collaboration'
  | 'collaboration-team-progress'
  | 'add-extra-dir'
  | 'project-settings'
  | `plugin-completion:${string}`;

export interface ComposerSuggestionAction {
  id: ComposerSuggestionActionId;
  label: string;
  searchText?: string;
  checked?: boolean;
  disabled?: boolean;
  disabledReason?: string;
  opensPanelPage?: boolean;
  run: () => void;
  canRun?: () => boolean;
}

export type ComposerSuggestionEntry =
  | {
      kind: 'resource';
      item: AtResourceItem;
      disabled?: boolean;
      disabledReason?: string;
    }
  | { kind: 'action'; action: ComposerSuggestionAction };

export interface ComposerPluginSuggestion {
  item: AtResourceItem;
  disabled?: boolean;
  disabledReason?: string;
}

export type ComposerAtActivation =
  | { activation: 'typed'; from: number; query: string }
  | { activation: 'synthetic'; from: number; query: string };

export function resolveComposerAtActivation({
  typed,
  syntheticAnchor,
  syntheticQuery,
}: {
  typed: { from: number; query: string } | null;
  syntheticAnchor: number | null;
  syntheticQuery: string | null;
}): ComposerAtActivation | null {
  if (syntheticAnchor !== null && syntheticQuery !== null) {
    return { activation: 'synthetic', from: syntheticAnchor, query: syntheticQuery };
  }
  return typed ? { activation: 'typed', ...typed } : null;
}

export const EMPTY_QUERY_CONTEXT_SECTION_LIMIT = 3;

export function resolveComposerSuggestionKey(event: KeyboardEvent): string | null {
  if (event.isComposing || (event.key === 'Enter' && event.shiftKey)) return null;
  return event.key;
}

export function composerSuggestionEntryKey(entry: ComposerSuggestionEntry): string {
  return entry.kind === 'action'
    ? `action:${entry.action.id}`
    : `resource:${entry.item.type}:${entry.item.pluginId ?? ''}:${entry.item.relPath}`;
}

export function isComposerSuggestionEntryDisabled(entry: ComposerSuggestionEntry): boolean {
  return entry.kind === 'action' ? entry.action.disabled === true : entry.disabled === true;
}

export function isComposerDirectoryAction(id: ComposerSuggestionActionId): boolean {
  return id === 'add-extra-dir' || id === 'project-settings';
}

export function nextEnabledSuggestionIndex(
  entries: readonly ComposerSuggestionEntry[],
  current: number,
  delta: 1 | -1,
): number {
  if (entries.length === 0) return current;
  let i = current;
  for (let step = 0; step < entries.length; step++) {
    i = (i + delta + entries.length) % entries.length;
    if (!isComposerSuggestionEntryDisabled(entries[i])) return i;
  }
  return current;
}

export function firstEnabledSuggestionIndex(
  entries: readonly ComposerSuggestionEntry[],
): number {
  const idx = entries.findIndex((entry) => !isComposerSuggestionEntryDisabled(entry));
  return idx >= 0 ? idx : 0;
}

function scoreAction(action: ComposerSuggestionAction, q: string): number {
  return scoreAtResourceItem(
    {
      type: 'file',
      name: action.label,
      relPath: action.searchText ?? '',
      ...resourceSearchKeys(action.label, action.searchText ?? ''),
    },
    q,
  );
}

interface BuildComposerSuggestionEntriesInput {
  query: string;
  actions: readonly ComposerSuggestionAction[];
  resources: readonly AtResourceItem[];
  plugins: readonly ComposerPluginSuggestion[];
}

export function buildComposerSuggestionEntries(
  input: BuildComposerSuggestionEntriesInput,
): ComposerSuggestionEntry[] {
  const q = normalizeSearchText(input.query.trim());
  if (!q) {
    const entries: ComposerSuggestionEntry[] = [];
    const attach = input.actions.find((a) => a.id === 'attach-files');
    if (attach) entries.push({ kind: 'action', action: attach });
    for (const action of input.actions) {
      if (
        action.id === 'attach-files'
        || isComposerDirectoryAction(action.id)
      ) continue;
      entries.push({ kind: 'action', action });
    }
    for (const type of ['bot', 'browser-tab', 'agent'] as const) {
      let count = 0;
      for (const item of input.resources) {
        if (item.type !== type) continue;
        entries.push({ kind: 'resource', item });
        count += 1;
        if (count >= EMPTY_QUERY_CONTEXT_SECTION_LIMIT) break;
      }
    }
    for (const plugin of input.plugins) {
      entries.push({
        kind: 'resource',
        item: plugin.item,
        ...(plugin.disabled ? { disabled: true } : {}),
        ...(plugin.disabledReason ? { disabledReason: plugin.disabledReason } : {}),
      });
    }
    for (const action of input.actions) {
      if (isComposerDirectoryAction(action.id)) entries.push({ kind: 'action', action });
    }
    return entries;
  }

  const scored: Array<{ entry: ComposerSuggestionEntry; score: number; label: string }> = [];
  for (const action of input.actions) {
    if (action.disabled) continue;
    const s = scoreAction(action, q);
    if (s >= 0) scored.push({ entry: { kind: 'action', action }, score: s, label: action.label });
  }
  for (const item of input.resources) {
    const s = scoreAtResourceItem(item, q);
    if (s >= 0) scored.push({ entry: { kind: 'resource', item }, score: s, label: item.name });
  }
  for (const plugin of input.plugins) {
    if (plugin.disabled) continue;
    const s = scoreAtResourceItem(plugin.item, q);
    if (s >= 0) {
      scored.push({
        entry: { kind: 'resource', item: plugin.item },
        score: s,
        label: plugin.item.name,
      });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.label.localeCompare(b.label));
  if (scored.length > AT_MENTION_SEARCH_RESULT_LIMIT) {
    scored.length = AT_MENTION_SEARCH_RESULT_LIMIT;
  }
  return scored.map((s) => s.entry);
}
