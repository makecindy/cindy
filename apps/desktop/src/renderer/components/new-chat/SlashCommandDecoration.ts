/**
 * SlashCommandDecoration — slash 指令的可编辑确认胶囊。
 *
 * 文档里始终保存普通文本 `/command`;只有完整命中当前会话可用命令时才用
 * ProseMirror decoration 加上胶囊外观。这样光标、选择与 Backspace 都保持
 * 浏览器原生逐字行为,而不是把 slash 指令变成不可拆分的 atom chip。
 *
 * roster 由 ChatInput 在 loadAllCommands 完成后推入,plugin 不在输入热路径做 IPC。
 * 旧草稿里曾保存过的 `mentionChip(kind=slash)` 会在首个 transaction 中无损迁移
 * 回纯文本,同时保留其后的原有空格与正文。
 */
import { Extension, Mark, type Editor } from '@tiptap/core';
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
    // Palette shows `git`; Pi wire form is `skill:git`. Both must light the pill.
    if (runtime) byName.set(runtime.toLowerCase(), command);
  }
  rosterLookupCache.set(commands, byName);
  return byName;
}

/** 找出所有边界合法且完整命中 roster 的 `/command` 纯文本区间。 */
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

function buildDecorations(doc: PMNode, commands: SlashCommandRoster): DecorationSet {
  const matches = findSlashCommandMatches(doc, commands);
  if (matches.length === 0) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  for (const match of matches) {
    const token = doc.textBetween(match.from, match.to);
    const { command } = match;
    // Keep the full invocation in the document for drafts, editing, and sending.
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
            label.textContent = labelPrefix;
            return label;
          }, { side: -1, ignoreSelection: true, key: labelPrefix }),
        );
      }
    }
    decorations.push(Decoration.inline(match.from, match.to, slashPillAttrs(command)));
  }
  return DecorationSet.create(doc, decorations);
}

export const MENU_AGENT_SKILL_MARK = 'menuAgentSkill';

// Keep menu intent on editable text and in the draft JSON. A pasted HTML span
// cannot create this mark, and adjacent typing must not inherit it.
export const MenuAgentSkillMark = Mark.create({
  name: MENU_AGENT_SKILL_MARK,
  inclusive: false,
  addAttributes: () => ({ name: { default: null, rendered: false } }),
  renderHTML: () => ['span', 0],
});

/** Palette selection replaces the slash run with editable text. */
export function replaceSlashCommandRunWithText(
  tr: Transaction,
  schema: Schema,
  from: number,
  to: number,
  commandName: string,
  subtype?: 'agent-skill',
): Transaction {
  const mark = subtype === 'agent-skill' ? schema.marks[MENU_AGENT_SKILL_MARK] : undefined;
  if (mark) {
    return tr.replaceWith(from, to, [schema.text('/' + commandName, [mark.create({ name: commandName })]), schema.text(' ')]);
  }
  return tr.replaceWith(from, to, schema.text(`/${commandName} `));
}

/** Names that may already be visible in the editor for a selected palette row. */
export function commandPaletteReplacementNames(command: UnifiedCommand): string[] {
  const names = [command.name];
  if (command.kind === 'desktop' && command.label) names.push(command.label);
  if (command.kind === 'agent-skill' && command.runtimeCommandName) {
    names.push(command.runtimeCommandName);
  }
  return names;
}

/**
 * Resolve the slash range owned by the active palette query.
 *
 * Text after the caret may be an existing draft, so it is consumed only when
 * it completes the selected command and ends at a real inline boundary.
 */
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

/** Return the command roster currently used by the decoration plugin. */
export function getSlashCommandRoster(state: EditorState): SlashCommandRoster {
  return PLUGIN_KEY.getState(state)?.commands ?? [];
}

/** Return a roster update carried by this transaction, if present. */
export function getSlashCommandRosterUpdate(
  tr: Transaction,
): SlashCommandRoster | undefined {
  return tr.getMeta(META_KEY) as SlashCommandRoster | undefined;
}

/** Return the exact slash runs currently decorated by this editor's roster. */
export function getDecoratedSlashCommandMatches(editor: Editor): SlashCommandMatch[] {
  return findSlashCommandMatches(editor.state.doc, getSlashCommandRoster(editor.state));
}

// Only the leading token can choose an Agent over a window command. Editing
// that token clears the choice, including replacing it with identical text.
export function selectWindowSlashCommand(tr: Transaction, command: UnifiedCommand): void {
  tr.setMeta(SELECTION_META_KEY, { command, to: command.name.length + 2 });
}

export function selectedWindowSlashCommand(state: EditorState): UnifiedCommand | undefined {
  return PLUGIN_KEY.getState(state)?.selection?.command;
}

/** 导出供 ProseMirror state 层测试 roster、退格与 legacy 草稿迁移。 */
export function createSlashCommandPlugin(): Plugin<SlashCommandPluginState> {
  return new Plugin<SlashCommandPluginState>({
    key: PLUGIN_KEY,
    state: {
      init(_config, state): SlashCommandPluginState {
        return { commands: [], decorations: buildDecorations(state.doc, []) };
      },
      apply(tr, old): SlashCommandPluginState {
        const roster = tr.getMeta(META_KEY) as SlashCommandRoster | undefined;
        const chosen = tr.getMeta(SELECTION_META_KEY) as SlashCommandPluginState['selection'];
        if (!roster && !tr.docChanged && !chosen) return old;
        let selection = old.selection;
        if (selection && tr.docChanged) {
          const { command, to } = selection;
          for (const [index, map] of tr.mapping.maps.entries()) {
            map.forEach((from) => {
              if (from < to) selection = undefined;
              if (selection && from === to) {
                // The token ends just before the space inserted by the palette.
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
        return { commands, decorations: buildDecorations(tr.doc, commands), selection };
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
