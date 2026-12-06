import { botGroupInputElement, type BotGroupTextInput } from './botGroupTextInput';
/**
 * 群聊 @ 点名候选：主群输入框与 Thread 回复框共用的一套状态与候选列表。
 *
 * 输入 `@` 弹出分组候选，完整名称唯一匹配时默认高亮该项。上下键移动、Enter / Tab 选中、Esc 收起。
 * 收起只对当次的 `@` 生效。选中候选时记下 botId（绑定到正文里那一个点名，随编辑移动、
 * 删改即忘记），发送时与正文一起交给 resolveBotGroupMentions，同名伙伴靠它区分。
 * 解析规则本身在 botGroupMentions.ts（Desktop 与手机同一套）。
 *
 * 宿主只负责文字状态、发送与 IME 判断：输入框的新值交给 `onChange`，键盘事件先交给
 * `onKeyDown`，返回 true 表示候选已经处理了这个键（例如候选打开时的 Enter 是选中而不是发送）。
 */
import {
  Fragment,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from 'react';
import { Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { currentSelectedOption } from '@/components/ui/dropdown-menu-highlight';
import {
  COMPOSER_MENU_ROW,
  MenuHighlightLayer,
  menuPanelAttrs,
  menuRowAttrs,
  useMenuPanel,
  withMenuLabels,
} from '@/components/ui/menu-row';
import { cn } from '@/lib/utils';
import type { BotGroupMemberView } from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';
import {
  ambiguousBotGroupMentionLabels,
  findBotGroupMentionQuery,
  insertBotGroupMemberMention,
  insertBotGroupMention,
  botGroupReplyMention,
  resolveBotGroupMentions,
  retainBotGroupTrackedMentions,
  type BotGroupTrackedMention,
} from './botGroupMentions';
import {
  botGroupMentionOptions,
  type BotGroupMentionOption as MentionOption,
  chatGroupMentionRoster,
  isActiveBotGroupMember,
  sortBotGroupMentionCandidates,
} from '@cindy/maker-shared/botGroupPresentation';
import { createBotGroupMemberSearch } from '@cindy/maker-shared/botGroupMemberSearch';

const mentionHintKeys = {
  all: 'bots.groupChat.mention.allHint',
  allBots: 'bots.groupChat.mention.allBotsHint',
  assistant: 'bots.groupChat.mention.groupBuddyTag',
  buddy: 'bots.groupChat.server.settings.teammateTag',
  owner: 'bots.groupChat.server.settings.owner',
  admin: 'bots.groupChat.server.settings.admin',
} as const;

function optionKey(option: MentionOption): string {
  return option.kind === 'member' ? `member:${option.member.botId}` : option.kind;
}

function defaultMentionIndex(options: readonly MentionOption[], query = ''): number {
  if (!query) return 0;
  const normalize = (label: string) => label.normalize('NFKC').trim().toLowerCase();
  const needle = normalize(query);
  const exact = options.filter(option => normalize(option.label) === needle);
  return exact.length === 1 ? options.indexOf(exact[0]!) : 0;
}

export function useBotGroupMentionPicker({
  text,
  onTextChange,
  assistantEnabled = false,
  initialTracked,
  members,
  conversationKind,
  textareaRef,
  allLabels,
  disabled = false,
  allowMentionAll = true,
  allowMentionAllBots = false,
}: {
  text: string;
  initialTracked?: BotGroupTrackedMention[];
  /** Read-only composer states close the list and reject pending picks. */
  disabled?: boolean;
  /** Every text change from typing or picking goes through here. */
  onTextChange: (value: string) => void;
  assistantEnabled?: boolean;
  conversationKind?: 'direct';
  members: readonly BotGroupMemberView[];
  textareaRef: RefObject<BotGroupTextInput | null>;
  /** Labels that mean 「所有人」 when resolving; the first is the one offered. Defaults to the UI label. */
  allLabels?: readonly string[];
  allowMentionAll?: boolean;
  allowMentionAllBots?: boolean;
}) {
  const { t } = useTranslation();
  const listboxId = useId();
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const [caret, setCaret] = useState(0);
  const [focused, setFocused] = useState(false);
  const [highlightKey, setHighlightKey] = useState<string | null>(null);
  const [dismissedStart, setDismissedStart] = useState<number | null>(null);
  const [tracked, setTrackedState] = useState<BotGroupTrackedMention[]>(initialTracked ?? []);
  const trackedRef = useRef<BotGroupTrackedMention[]>(tracked);
  trackedRef.current = tracked;
  const setTracked = (
    next: BotGroupTrackedMention[] | ((current: BotGroupTrackedMention[]) => BotGroupTrackedMention[]),
  ) => {
    setTrackedState((current) => {
      const resolved = typeof next === 'function' ? next(current) : next;
      trackedRef.current = resolved;
      return resolved;
    });
  };
  const selectionRef = useRef({ start: 0, end: 0 });
  const hasSelectionRef = useRef(false);
  const textRef = useRef(text);
  textRef.current = text;
  const pendingCaretRef = useRef<number | null>(null);
  const composingRef = useRef(false);
  // @ list: glide highlight on the aria-selected option; arrow keys stay in the textarea.
  const listRef = useMenuPanel<HTMLDivElement>(undefined, {
    lockWidth: false,
    options: {
      current: currentSelectedOption,
      currentAttributes: ['aria-selected'],
      keyboardSource: document,
    },
  });

  const allLabel = t('bots.groupChat.mention.all');
  const allBotsLabel = t('bots.groupChat.mention.allBots');
  const allBotLabels = useMemo(() => [allBotsLabel, 'bots'], [allBotsLabel]);
  const resolveLabels = useMemo(() => allLabels ?? [allLabel], [allLabels, allLabel]);
  const mentionMembers = useMemo(() => chatGroupMentionRoster(members, conversationKind, assistantEnabled), [members, conversationKind, assistantEnabled]);
  const activeMembers = useMemo(() => mentionMembers.filter(isActiveBotGroupMember), [mentionMembers]);
  const sortedActiveMembers = useMemo(
    () => sortBotGroupMentionCandidates(activeMembers),
    [activeMembers],
  );
  const searchMembers = useMemo(() => createBotGroupMemberSearch(sortedActiveMembers), [sortedActiveMembers]);
  const query = focused && !disabled ? findBotGroupMentionQuery(text, caret, sortedActiveMembers) : null;
  const queryText = query?.query;
  const options = useMemo<MentionOption[]>(() => {
    if (queryText === undefined || activeMembers.length === 0) return [];
    return botGroupMentionOptions(searchMembers(queryText), queryText, {
      allBots: allowMentionAllBots ? allBotsLabel : undefined,
      all: allowMentionAll ? allLabel : undefined,
    });
  }, [activeMembers.length, allLabel, allBotsLabel, allowMentionAll, allowMentionAllBots, queryText, searchMembers]);
  const open = query !== null && options.length > 0 && dismissedStart !== query.start;
  const defaultIndex = useMemo(() => defaultMentionIndex(options, queryText), [options, queryText]);
  const selectedIndex = highlightKey === null ? -1 : options.findIndex(option => optionKey(option) === highlightKey);
  const activeIndex = selectedIndex < 0 ? defaultIndex : selectedIndex;

  // Put the caret after a picked name once React has written the new value.
  useLayoutEffect(() => {
    const element = textareaRef.current;
    const nextCaret = pendingCaretRef.current;
    if (!element || nextCaret === null) return;
    pendingCaretRef.current = null;
    element.setSelectionRange(nextCaret, nextCaret);
  }, [text, textareaRef]);

  // A long roster scrolls; keep the keyboard choice in view.
  useLayoutEffect(() => {
    if (!open) return;
    document.getElementById(`${listboxId}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex, listboxId]);

  const syncCaret = () => {
    const element = textareaRef.current;
    // Focus can return before React writes a picked mention and its new caret.
    if (!element || pendingCaretRef.current !== null) return;
    selectionRef.current = {
      start: element.selectionStart ?? element.value.length,
      end: element.selectionEnd ?? element.value.length,
    };
    hasSelectionRef.current = true;
    setCaret(selectionRef.current.start);
  };

  const applyTextAndCaret = (next: { text: string; caret: number }) => {
    // A pick obeys the field's own maxLength, as typing does (a programmatic value would skip it).
    const limit = textareaRef.current?.maxLength ?? -1;
    if (limit >= 0 && next.text.length > limit) return false;
    // Re-picking a namesake can leave the text as is; then no re-render moves the caret.
    if (next.text === textRef.current) textareaRef.current?.setSelectionRange(next.caret, next.caret);
    else pendingCaretRef.current = next.caret;
    textRef.current = next.text;
    onTextChange(next.text);
    selectionRef.current = { start: next.caret, end: next.caret };
    hasSelectionRef.current = true;
    setCaret(next.caret);
    setHighlightKey(null);
    return true;
  };

  const applyChoice = (option: MentionOption, value: string, start: number, end: number) => {
    if (disabledRef.current) return;
    const next = insertBotGroupMention(value, { start, end }, option.label);
    if (!applyTextAndCaret(next)) return;
    setTracked((current) => {
      const remaining = retainBotGroupTrackedMentions(value, next.text, {
        members: mentionMembers,
        allLabels: resolveLabels, allBotLabels,
        tracked: current,
        editStart: start,
        editEnd: end,
      });
      return option.kind === 'member'
        ? [...remaining, { botId: option.member.botId, label: option.label, start }]
        : remaining;
    });
    textareaRef.current?.focus();
  };

  // Blurring lets the IME commit before we read text and full-text selection offsets.
  const settleComposition = (apply: (input: BotGroupTextInput) => void): boolean => {
    const input = textareaRef.current;
    const element = botGroupInputElement(input);
    if (!composingRef.current || !input || !element) return false;
    element.blur();
    requestAnimationFrame(() => {
      if (!disabledRef.current && textareaRef.current === input && element.ownerDocument.activeElement === element.ownerDocument.body) {
        apply(input);
      }
    });
    return true;
  };

  const choose = (option: MentionOption | undefined) => {
    if (!option || !query || disabledRef.current) return;
    if (!settleComposition(input => {
      const value = input.value;
      const end = input.selectionStart ?? value.length;
      const current = findBotGroupMentionQuery(value, end, activeMembers);
      if (current?.start === query.start) applyChoice(option, value, current.start, end);
    })) applyChoice(option, text, query.start, caret);
  };

  /** Typing reads the updated DOM; programmatic edits supply the previous range. */
  const onChange = (value: string, edit?: { start: number; end: number; caret: number }) => {
    const nextCaret = edit?.caret ?? textareaRef.current?.selectionStart ?? value.length;
    const editStart = edit?.start ?? Math.min(selectionRef.current.start, nextCaret);
    const editEnd = edit?.end ?? selectionRef.current.end;
    // Submitted and refined events can arrive before React commits either value.
    const previousText = textRef.current;
    textRef.current = value;
    if (edit) pendingCaretRef.current = nextCaret;
    onTextChange(value);
    setTracked((current) =>
      retainBotGroupTrackedMentions(previousText, value, {
        members: mentionMembers,
        allLabels: resolveLabels, allBotLabels,
        tracked: current,
        editStart,
        editEnd,
      }),
    );
    selectionRef.current = { start: nextCaret, end: nextCaret };
    hasSelectionRef.current = true;
    setCaret(nextCaret);
    setHighlightKey(null);
    // A dismissed picker stays closed only for the `@` it was closed on.
    if (findBotGroupMentionQuery(value, nextCaret, activeMembers)?.start !== dismissedStart) setDismissedStart(null);
  };

  /** Arrow keys, Enter / Tab and Esc while the list is open; true when the key was used. */
  const onKeyDown = (event: KeyboardEvent<HTMLElement>): boolean => {
    if (!open || !query) return false;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      const next = (activeIndex + step + options.length) % options.length;
      setHighlightKey(optionKey(options[next]!));
      return true;
    }
    if ((event.key === 'Enter' || event.key === 'Tab') &&
        !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
      event.preventDefault();
      choose(options[activeIndex]);
      return true;
    }
    if (event.key === 'Escape') {
      // Only the list closes; a panel listening for Esc sees defaultPrevented and stays.
      event.preventDefault();
      event.stopPropagation();
      setDismissedStart(query.start);
      return true;
    }
    return false;
  };

  /** Spread onto the textarea; the host wires `onChange` and composes `onKeyDown` itself. */
  const textareaProps = {
    'aria-autocomplete': 'list' as const,
    'aria-controls': open ? listboxId : undefined,
    'aria-activedescendant': open ? `${listboxId}-${activeIndex}` : undefined,
    onSelect: syncCaret,
    onFocus: () => {
      setFocused(true);
      syncCaret();
    },
    onBlur: () => {
      composingRef.current = false;
      setFocused(false);
    },
  };

  /** The text was sent or replaced from outside: forget picks and the caret. */
  const reset = () => {
    selectionRef.current = { start: 0, end: 0 };
    hasSelectionRef.current = false;
    setCaret(0);
    trackedRef.current = [];
    setTracked([]);
    setHighlightKey(null);
    setDismissedStart(null);
  };

  const list = open ? (
    <div
      ref={listRef}
      id={listboxId}
      role="listbox"
      aria-label={t('bots.groupChat.mention.label')}
      {...menuPanelAttrs}
      // Shared menu panel (DESIGN §4): Board border and menu surface; no shadow, per the
      // zero-shadow Bot surfaces (botDesignContract.test.ts). Capped and scrolling so a big
      // roster stays inside a short window or the narrow thread panel.
      className="absolute bottom-full left-0 z-page-float mb-2 flex max-h-72 w-80 max-w-full flex-col gap-0.5 overflow-y-auto rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-1.5"
    >
      <MenuHighlightLayer />
      {options.map((option, index) => {
        const hint = option.kind === 'member' ? option.badge : option.kind;
        const key = optionKey(option);
        return <Fragment key={key}>
          {option.dividerBefore && (
            <hr aria-hidden="true" className="mx-1 my-1.5 shrink-0 border-0 border-t border-[var(--cmd-palette-border)]" />
          )}
          <div
            id={`${listboxId}-${index}`}
            role="option"
            aria-selected={index === activeIndex}
            // Keep focus (and the caret) in the textarea while picking.
            onMouseDown={(event) => event.preventDefault()}
            onMouseEnter={() => setHighlightKey(key)}
            onClick={() => choose(option)}
            {...menuRowAttrs()}
            className={cn(COMPOSER_MENU_ROW, 'flex shrink-0 cursor-pointer items-center gap-2.5 px-2.5 py-1.5')}
          >
            {option.kind !== 'member' ? (
              <span
                aria-hidden
                className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-secondary)]"
              >
                <Users size={13} />
              </span>
            ) : (
              <BotAvatar bot={option.member} size="xs" className="h-6 w-6 text-12" />
            )}
            {withMenuLabels(<span className="min-w-0 flex-1 truncate">{option.label}</span>)}
            {hint && (
              <span className="shrink-0 text-12 font-normal leading-[1.33] text-[var(--cmd-palette-item-meta)]">
                {t(mentionHintKeys[hint])}
              </span>
            )}
          </div>
        </Fragment>;
      })}
    </div>
  ) : null;

  return {
    list,
    textareaProps,
    onChange,
    onKeyDown,
    composingRef,
    mentionReplyAuthor(authorId: string | null) {
      if (disabledRef.current || conversationKind === 'direct') return;
      const author = activeMembers.find(member => member.botId === authorId);
      const next = botGroupReplyMention(textRef.current, trackedRef.current, author);
      if (next && applyTextAndCaret(next)) {
        trackedRef.current = next.tracked;
        setTracked(next.tracked);
      }
    },
    mentionMember(memberId: string): boolean {
      if (disabledRef.current || conversationKind === 'direct') return false;
      const target = activeMembers.find(member => member.botId === memberId && member.isSelf !== true);
      if (!target) return false;
      const input = textareaRef.current;
      const apply = (value: string, selection: { start: number; end: number }) => {
        const next = insertBotGroupMemberMention(value, trackedRef.current, selection, target);
        if (!next) return false;
        if (next.duplicated) {
          input?.focus();
          input?.setSelectionRange(next.caret, next.caret);
          return true;
        }
        if (!applyTextAndCaret(next)) return false;
        trackedRef.current = next.tracked;
        setTracked(next.tracked);
        input?.focus();
        return true;
      };
      if (settleComposition(committed => {
        const value = committed.value;
        apply(value, { start: committed.selectionStart ?? value.length, end: committed.selectionEnd ?? value.length });
      })) return true;
      const value = textRef.current;
      const domEl = botGroupInputElement(input);
      const isActive = Boolean(domEl && domEl.ownerDocument.activeElement === domEl);
      const selection = isActive && input && pendingCaretRef.current === null
        ? { start: input.selectionStart ?? textRef.current.length, end: input.selectionEnd ?? textRef.current.length }
        : hasSelectionRef.current
          ? selectionRef.current
          : { start: textRef.current.length, end: textRef.current.length };
      return apply(value, selection);
    },
    tracked,
    setTracked,
    reset,
    /** Resolve who the text addresses, using the picks; `roster` defaults to the current members. */
    resolve: (value: string, roster: readonly BotGroupMemberView[] = members) =>
      resolveBotGroupMentions(value, { members: chatGroupMentionRoster(roster, conversationKind, assistantEnabled), allLabels: resolveLabels, allBotLabels, tracked }),
    /** Typed names several members share: they name nobody, so sending asks to pick from the list. */
    ambiguous: (value: string, roster: readonly BotGroupMemberView[] = members) =>
      ambiguousBotGroupMentionLabels(value, { members: chatGroupMentionRoster(roster, conversationKind, assistantEnabled), allLabels: resolveLabels, allBotLabels, tracked }),
  };
}
