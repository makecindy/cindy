import { Extension, type Editor } from '@tiptap/core';
import type { Node as PMNode, Schema } from '@tiptap/pm/model';
import { Plugin, PluginKey, type EditorState, type Transaction } from '@tiptap/pm/state';
import { Decoration, DecorationSet } from '@tiptap/pm/view';

import { slashCommandRuntimePrefixLength } from '@cindy/maker-shared/composer-palette';

import type { UnifiedCommand } from '@/lib/slashCommands';

const PLUGIN_KEY = new PluginKey<SlashCommandPluginState>('slashCommandDecoration');
const SELECTION_META_KEY = 'selectedWindowSlashCommand';
const META_KEY = 'slashCommandDecoration';

export type SlashCommandRosterItem = Pick<UnifiedCommand, 'name' | 'description'> & {
  runtimeCommandName?: string;
  buddyLabel?: string;
};
export type SlashCommandRoster = ReadonlyArray<SlashCommandRosterItem>;

interface SlashCommandPluginState {
  commands: SlashCommandRoster;
  decorations: DecorationSet;
  selection?: { command: UnifiedCommand; to: number };
  editingRange?: { from: number; to: number };
}

export interface SlashCommandMatch {
  from: number;
  to: number;
  command: SlashCommandRosterItem;
}

function previousInlineAllowsSlash(parent: PMNode, childIndex: number): boolean {
  if (childIndex === 0) return true;
  const previous = parent.child(childIndex - 1);
  if (!previous.isText) return true;
  return /\s$/.test(previous.text ?? '');
}

function nextInlineEndsSlashRun(parent: PMNode, childIndex: number): boolean {
  if (childIndex + 1 >= parent.childCount) return true;
  const next = parent.child(childIndex + 1);
  if (!next.isText) return true;
  return /^\s/.test(next.text ?? '');
}

const rosterLookupCache = new WeakMap<SlashCommandRoster, Map<string, SlashCommandRosterItem>>();
const docMatchesCache = new WeakMap<PMNode, WeakMap<SlashCommandRoster, SlashCommandMatch[]>>();
const checkedLegacyDocs = new WeakSet<PMNode>();

function getRosterLookup(commands: SlashCommandRoster): Map<string, SlashCommandRosterItem> {
  const cached = rosterLookupCache.get(commands);
  if (cached) return cached;
  const byName = new Map<string, SlashCommandRosterItem>();
  for (const command of commands) {
    const name = command.name.trim();
    if (name) byName.set(name.toLowerCase(), command);
    const runtime = command.runtimeCommandName?.trim();
    if (runtime) byName.set(runtime.toLowerCase(), command);
  }
  rosterLookupCache.set(commands, byName);
  return byName;
}

export function findSlashCommandMatches(
  doc: PMNode,
  commands: SlashCommandRoster,
): SlashCommandMatch[] {
  if (commands.length === 0) return [];
  let byRoster = docMatchesCache.get(doc);
  const cached = byRoster?.get(commands);
  if (cached) return cached;

  const byName = getRosterLookup(commands);
  if (byName.size === 0) {
    if (!byRoster) {
      byRoster = new WeakMap();
      docMatchesCache.set(doc, byRoster);
    }
    const empty: SlashCommandMatch[] = [];
    byRoster.set(commands, empty);
    return empty;
  }

  const matches: SlashCommandMatch[] = [];
  doc.descendants((node, pos, parent, index) => {
    if (!node.isText || !parent) return true;
    const text = node.text ?? '';
    const run = /\/(\S+)/g;
    let candidate: RegExpExecArray | null;
    while ((candidate = run.exec(text)) !== null) {
      const start = candidate.index;
      const end = start + candidate[0].length;
      const startsAtBoundary =
        start > 0 ? /\s/.test(text[start - 1]) : previousInlineAllowsSlash(parent, index);
      if (!startsAtBoundary) continue;
      const endsAtBoundary =
        end < text.length ? /\s/.test(text[end]) : nextInlineEndsSlashRun(parent, index);
      if (!endsAtBoundary) continue;
      const command = byName.get(candidate[1].toLowerCase());
      if (!command) continue;
      matches.push({ from: pos + start, to: pos + end, command });
    }
    return true;
  });
  if (!byRoster) {
    byRoster = new WeakMap();
    docMatchesCache.set(doc, byRoster);
  }
  byRoster.set(commands, matches);
  return matches;
}

function slashPillAttrs(command: SlashCommandRosterItem): Record<string, string> {
  return {
    class: 'slash-cmd-pill',
    'data-slash-command': command.name,
    ...(command.description ? { title: command.description } : {}),
  };
}

// Keep separators and joined emoji sequences together without changing the draft.
const SLASH_PILL_SEPARATORS = /[\s\p{P}\p{S}][\p{M}\p{Emoji_Modifier}]*(?:\u200d[\p{S}][\p{M}\p{Emoji_Modifier}]*)*/gu;

function buildDecorations(doc: PMNode, commands: SlashCommandRoster): DecorationSet {
  const matches = findSlashCommandMatches(doc, commands);
  if (matches.length === 0) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  for (const match of matches) {
    const token = doc.textBetween(match.from, match.to);
    const { command } = match;
    const buddyPrefixLength =
      command.buddyLabel && token.toLowerCase().endsWith(command.name.toLowerCase())
        ? token.length - command.name.length + command.name.indexOf(':')
        : 0;
    const prefixLength = buddyPrefixLength || slashCommandRuntimePrefixLength(token, command);
    if (prefixLength > 0) {
      decorations.push(
        Decoration.inline(match.from + 1, match.from + 1 + prefixLength, {
          class: 'slash-cmd-runtime-prefix',
        }),
      );
    }
    if (buddyPrefixLength && command.buddyLabel) {
      const skillName = command.name.slice(command.name.indexOf(':') + 1);
      const labelPrefix = command.buddyLabel.slice(0, -skillName.length);
      if (labelPrefix) {
        decorations.push(
          Decoration.widget(match.from + 1 + buddyPrefixLength, (view) => {
            const label = view.dom.ownerDocument.createElement('span');
            label.className = 'slash-cmd-pill slash-cmd-buddy-label';
            let offset = 0;
            for (const separator of labelPrefix.matchAll(SLASH_PILL_SEPARATORS)) {
              label.append(labelPrefix.slice(offset, separator.index));
              const span = label.ownerDocument.createElement('span');
              span.className = 'slash-cmd-join-separator';
              span.textContent = separator[0].replaceAll(' ', '\u00a0');
              label.append(span);
              offset = separator.index + separator[0].length;
            }
            label.append(labelPrefix.slice(offset));
            return label;
          }, { side: -1, ignoreSelection: true, key: labelPrefix }),
        );
      }
    }
    decorations.push(Decoration.inline(match.from, match.to, slashPillAttrs(command)));
    // Other inline decorations can split one command into multiple DOM spans.
    // Mark its first character so CSS can join only fragments of this instance.
    decorations.push(Decoration.inline(match.from, match.from + 1, { class: 'slash-cmd-start' }));
    for (const separator of token.matchAll(SLASH_PILL_SEPARATORS)) {
      const index = separator.index;
      if (index < 1 + prefixLength) continue;
      decorations.push(
        Decoration.inline(match.from + index, match.from + index + separator[0].length, {
          class: 'slash-cmd-join-separator',
        }),
      );
    }
  }
  return DecorationSet.create(doc, decorations);
}

export function replaceSlashCommandRunWithText(
  tr: Transaction,
  schema: Schema,
  from: number,
  to: number,
  commandName: string,
): Transaction {
  return tr.replaceWith(from, to, schema.text(`/${commandName} `));
}

export function commandPaletteReplacementNames(command: UnifiedCommand): string[] {
  const names = [command.name];
  if (command.kind === 'desktop' && command.label) names.push(command.label);
  if (command.kind === 'agent-skill' && command.runtimeCommandName) {
    names.push(command.runtimeCommandName);
  }
  return names;
}

export function resolveSlashCommandRunEnd(
  doc: PMNode,
  from: number,
  query: string,
  commandNames: readonly string[],
): number {
  const cursorEnd = from + 1 + query.length;
  if (!query) return cursorEnd;

  let $cursor;
  try {
    $cursor = doc.resolve(cursorEnd);
  } catch {
    return cursorEnd;
  }
  const parent = $cursor.parent;
  const queryLower = query.toLowerCase();

  for (const rawName of commandNames) {
    const name = rawName.trim();
    if (!name.toLowerCase().startsWith(queryLower)) continue;
    const suffix = name.slice(query.length);
    if (!suffix) return cursorEnd;

    const suffixEnd = $cursor.parentOffset + suffix.length;
    if (suffixEnd > parent.content.size) continue;
    const actualSuffix = parent.textBetween($cursor.parentOffset, suffixEnd, '\n', '\0');
    if (actualSuffix.toLowerCase() !== suffix.toLowerCase()) continue;

    const next = suffixEnd < parent.content.size ? parent.childAfter(suffixEnd) : null;
    const nextNode = next?.node;
    const nextOffset = next?.offset;
    let followingWhitespaceLength = 0;
    if (nextNode?.isText && nextOffset !== undefined) {
      const nextCharacter = (nextNode.text ?? '')[suffixEnd - nextOffset];
      if (nextCharacter && !/\s/.test(nextCharacter)) continue;
      if (nextCharacter) followingWhitespaceLength = nextCharacter.length;
    }
    return cursorEnd + suffix.length + followingWhitespaceLength;
  }

  return cursorEnd;
}

function migrateLegacySlashChips(state: EditorState): Transaction | null {
  if (checkedLegacyDocs.has(state.doc)) return null;
  const legacy: Array<{ from: number; to: number; command: string }> = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name !== 'mentionChip' || node.attrs.kind !== 'slash') return true;
    const command = String(node.attrs.path || node.attrs.label || '');
    legacy.push({ from: pos, to: pos + node.nodeSize, command });
    return false;
  });
  if (legacy.length === 0) {
    checkedLegacyDocs.add(state.doc);
    return null;
  }

  const tr = state.tr;
  for (let i = legacy.length - 1; i >= 0; i -= 1) {
    const item = legacy[i];
    tr.replaceWith(item.from, item.to, state.schema.text(`/${item.command}`));
  }
  return tr.setMeta('addToHistory', false);
}

export function setSlashCommandRoster(editor: Editor | null, commands: SlashCommandRoster): void {
  if (!editor || editor.isDestroyed) return;
  const current = PLUGIN_KEY.getState(editor.state);
  if (current && current.commands === commands) return;
  editor.view.dispatch(editor.state.tr.setMeta(META_KEY, commands));
}

export function getSlashCommandRoster(state: EditorState): SlashCommandRoster {
  return PLUGIN_KEY.getState(state)?.commands ?? [];
}

export function getSlashCommandRosterUpdate(
  tr: Transaction,
): SlashCommandRoster | undefined {
  return tr.getMeta(META_KEY) as SlashCommandRoster | undefined;
}

export function getDecoratedSlashCommandMatches(editor: Editor): SlashCommandMatch[] {
  return findSlashCommandMatches(editor.state.doc, getSlashCommandRoster(editor.state));
}

export function selectWindowSlashCommand(tr: Transaction, command: UnifiedCommand): void {
  tr.setMeta(SELECTION_META_KEY, { command, to: command.name.length + 2 });
}

export function selectedWindowSlashCommand(state: EditorState): UnifiedCommand | undefined {
  return PLUGIN_KEY.getState(state)?.selection?.command;
}

export function getEditedSlashCommandEnd(state: EditorState, from: number): number | undefined {
  const range = PLUGIN_KEY.getState(state)?.editingRange;
  return range?.from === from ? range.to : undefined;
}

function trackEditedRange(
  tr: Transaction,
  previous: SlashCommandPluginState,
  oldState: EditorState,
): { from: number; to: number } | undefined {
  const selection = oldState.selection;
  let range = previous.editingRange;
  if (!range && tr.docChanged) {
    range = findSlashCommandMatches(oldState.doc, previous.commands).find(
      (match) => selection.from > match.from && selection.to <= match.to,
    );
  }
  if (!range || selection.from <= range.from || selection.to > range.to) return undefined;

  let { from, to } = range;
  for (const map of tr.mapping.maps) {
    let safe = true;
    map.forEach((start, end) => {
      if (start <= from || end > to || (start === to && end === to)) safe = false;
    });
    if (!safe) return undefined;
    from = map.map(from, 1);
    to = map.map(to, -1);
  }
  const nextSelection = tr.selection;
  if (nextSelection.from <= from || nextSelection.to > to) return undefined;
  const text = tr.doc.textBetween(from, to, '\n', '\0');
  if (!/^\/[^\s\0]+$/.test(text)) return undefined;
  return { from, to };
}

export function createSlashCommandPlugin(): Plugin<SlashCommandPluginState> {
  return new Plugin<SlashCommandPluginState>({
    key: PLUGIN_KEY,
    state: {
      init(_config, state): SlashCommandPluginState {
        return { commands: [], decorations: buildDecorations(state.doc, []) };
      },
      apply(tr, old, oldState): SlashCommandPluginState {
        const roster = tr.getMeta(META_KEY) as SlashCommandRoster | undefined;
        const chosen = tr.getMeta(SELECTION_META_KEY) as SlashCommandPluginState['selection'];
        let selection = old.selection;
        if (selection && tr.docChanged) {
          const { command, to } = selection;
          for (const [index, map] of tr.mapping.maps.entries()) {
            map.forEach((from) => {
              if (from < to) selection = undefined;
              if (selection && from === to) {
                const firstBlock = (tr.docs[index + 1] ?? tr.doc).firstChild;
                const prefix = firstBlock && firstBlock.content.size >= to
                  ? firstBlock.textBetween(0, to, '', '\uFFFC')
                  : '';
                if (prefix.slice(0, -1) !== `/${command.name}` || !/\s$/.test(prefix)) {
                  selection = undefined;
                }
              }
            });
            if (!selection) break;
          }
        }
        selection = chosen ?? selection;
        const commands = roster ?? old.commands;
        const editingRange = trackEditedRange(tr, old, oldState);
        return {
          commands,
          decorations: roster || tr.docChanged ? buildDecorations(tr.doc, commands) : old.decorations,
          selection,
          editingRange,
        };
      },
    },
    appendTransaction(_transactions, _oldState, newState) {
      return migrateLegacySlashChips(newState);
    },
    props: {
      decorations(state) {
        return this.getState(state)?.decorations ?? DecorationSet.empty;
      },
    },
  });
}

export const SlashCommandDecoration = Extension.create({
  name: 'slashCommandDecoration',

  addProseMirrorPlugins() {
    return [createSlashCommandPlugin()];
  },
});
