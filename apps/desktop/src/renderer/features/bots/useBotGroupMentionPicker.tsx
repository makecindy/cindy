import { botGroupInputElement, type BotGroupMappedEdit, type BotGroupTextInput } from './botGroupTextInput';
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
  type BotGroupMentionContextInput,
  type BotGroupMentionOption as MentionOption,
  chatGroupMentionRoster,
  collectBotGroupMentionContextIds,
  isActiveBotGroupMember,
  sortBotGroupMentionCandidates,
} from '@cindy/maker-shared/botGroupPresentation';
import { createBotGroupMentionSearch } from '@cindy/maker-shared/botGroupMemberSearch';

const mentionHintKeys = {
  all: 'bots.groupChat.mention.allHint',
  allBots: 'bots.groupChat.mention.allBotsHint',
  assistant: 'bots.groupChat.mention.groupBuddyTag',
  ownBuddy: 'bots.groupChat.mention.myBuddyTag',
  buddy: 'bots.groupChat.server.settings.teammateTag',
  owner: 'bots.groupChat.server.settings.owner',
  admin: 'bots.groupChat.server.settings.admin',
  thread: 'bots.groupChat.mention.inThreadHint',
  recent: 'bots.groupChat.mention.recentHint',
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
  mentionContext = null,
}: {
  text: string;
  initialTracked?: BotGroupTrackedMention[];
  disabled?: boolean;
  onTextChange: (value: string) => void;
  assistantEnabled?: boolean;
  conversationKind?: 'direct';
  members: readonly BotGroupMemberView[];
  textareaRef: RefObject<BotGroupTextInput | null>;
  allLabels?: readonly string[];
  allowMentionAll?: boolean;
  allowMentionAllBots?: boolean;
  mentionContext?: BotGroupMentionContextInput | null;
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
  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const listRef = useMenuPanel<HTMLDivElement>(scrollContainerRef, {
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
  const contextIds = useMemo(
    () => collectBotGroupMentionContextIds(sortedActiveMembers, mentionContext),
    [sortedActiveMembers, mentionContext],
  );
  const searchMembers = useMemo(
    () => createBotGroupMentionSearch(sortedActiveMembers, { contextIds }),
    [sortedActiveMembers, contextIds],
  );
  const query = focused && !disabled ? findBotGroupMentionQuery(text, caret, sortedActiveMembers) : null;
  const queryText = query?.query;
  const options = useMemo<MentionOption[]>(() => {
    if (queryText === undefined || activeMembers.length === 0) return [];
    return botGroupMentionOptions(searchMembers(queryText), queryText, {
      allBots: allowMentionAllBots ? allBotsLabel : undefined,
      all: allowMentionAll ? allLabel : undefined,
    }, {
      mode: mentionContext?.mode,
      contextIds,
    });
  }, [activeMembers.length, allLabel, allBotsLabel, allowMentionAll, allowMentionAllBots, queryText, searchMembers, mentionContext?.mode, contextIds]);
  const open = query !== null && options.length > 0 && dismissedStart !== query.start;
  const defaultIndex = useMemo(() => defaultMentionIndex(options, queryText), [options, queryText]);
  const selectedIndex = highlightKey === null ? -1 : options.findIndex(option => optionKey(option) === highlightKey);
  const activeIndex = selectedIndex < 0 ? defaultIndex : selectedIndex;

  useLayoutEffect(() => {
    const element = textareaRef.current;
    const nextCaret = pendingCaretRef.current;
    if (!element || nextCaret === null) return;
    pendingCaretRef.current = null;
    element.setSelectionRange(nextCaret, nextCaret);
  }, [text, textareaRef]);

  useLayoutEffect(() => {
    if (!open) return;
    if (activeIndex === 0 && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = 0;
    }
    document.getElementById(`${listboxId}-${activeIndex}`)?.scrollIntoView?.({ block: 'nearest' });
  }, [open, activeIndex, queryText, listboxId]);

  const syncCaret = () => {
    const element = textareaRef.current;
    if (!element || pendingCaretRef.current !== null) return;
    selectionRef.current = {
      start: element.selectionStart ?? element.value.length,
      end: element.selectionEnd ?? element.value.length,
    };
    hasSelectionRef.current = true;
    setCaret(selectionRef.current.start);
  };

  const applyTextAndCaret = (next: { text: string; caret: number }) => {
    const limit = textareaRef.current?.maxLength ?? -1;
    if (limit >= 0 && next.text.length > limit) return false;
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

  const onChange = (value: string, edit?: { start: number; end: number; caret: number } | BotGroupMappedEdit) => {
    const nextCaret = edit?.caret ?? textareaRef.current?.selectionStart ?? value.length;
    const mapped = edit && 'mapRange' in edit ? edit : undefined;
    const range = edit && 'start' in edit ? edit : undefined;
    const editStart = range?.start ?? Math.min(selectionRef.current.start, nextCaret);
    const editEnd = range?.end ?? selectionRef.current.end;
    const previousText = textRef.current;
    textRef.current = value;
    if (edit && value !== previousText) pendingCaretRef.current = nextCaret;
    onTextChange(value);
    setTracked((current) =>
      retainBotGroupTrackedMentions(previousText, value, {
        members: mentionMembers,
        allLabels: resolveLabels, allBotLabels,
        tracked: current,
        editStart,
        editEnd,
        mapRange: mapped?.mapRange,
      }),
    );
    selectionRef.current = { start: nextCaret, end: nextCaret };
    hasSelectionRef.current = true;
    setCaret(nextCaret);
    setHighlightKey(null);
    if (findBotGroupMentionQuery(value, nextCaret, activeMembers)?.start !== dismissedStart) setDismissedStart(null);
  };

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
      event.preventDefault();
      event.stopPropagation();
      setDismissedStart(query.start);
      return true;
    }
    return false;
  };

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
      className="absolute bottom-full left-0 z-page-float mb-2 flex max-h-72 w-80 max-w-full flex-col gap-0.5 overflow-y-auto rounded-xl border border-[var(--cmd-palette-border)] bg-[var(--cmd-palette-bg)] p-1.5"
    >
      <MenuHighlightLayer />
      {options.map((option, index) => {
        const hint = option.kind !== 'member'
          ? option.kind
          : option.ownBuddy
            ? 'ownBuddy'
            : option.badge ?? option.recommended ?? null;
        const key = optionKey(option);
        return <Fragment key={key}>
          {option.dividerBefore && (
            <hr aria-hidden="true" className="mx-1 my-1.5 shrink-0 border-0 border-t border-[var(--cmd-palette-border)]" />
          )}
          <div
            id={`${listboxId}-${index}`}
            role="option"
            aria-selected={index === activeIndex}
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
    resolve: (value: string, roster: readonly BotGroupMemberView[] = members) =>
      resolveBotGroupMentions(value, { members: chatGroupMentionRoster(roster, conversationKind, assistantEnabled), allLabels: resolveLabels, allBotLabels, tracked }),
    ambiguous: (value: string, roster: readonly BotGroupMemberView[] = members) =>
      ambiguousBotGroupMentionLabels(value, { members: chatGroupMentionRoster(roster, conversationKind, assistantEnabled), allLabels: resolveLabels, allBotLabels, tracked }),
  };
}
