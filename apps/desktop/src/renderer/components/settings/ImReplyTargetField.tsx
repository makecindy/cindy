/**
 * IM 机器人子页里的「收到消息后」: 开新任务(按本页的项目 / 模型开任务)或交给某位伙伴。
 *
 * 交给伙伴只改落点, 凭证留在原处: 个人机器人的主人私聊进伙伴的对话, 群 / 话题各一条隐藏任务;
 * 官方机器人进伙伴那边单独的一条记录。模型、权限与记忆都来自伙伴, 所以页面里那几块开新任务专用的
 * 设置(项目 / 模型、人格、行为)随之收起, 选回开新任务原样回来。旧 preload 没有这组接口时整项不显示。
 *
 * 2026-11-29 主人定稿(原型 r1): 不交给伙伴的方式叫「开新任务」, 不用 Cindy 命名(内置伙伴也叫 Cindy);
 * 伙伴再多也只是一行一个下拉, 列表带头像与自我介绍, 超过 8 位出搜索, 末尾可直接新建伙伴并交给它。
 */

import { Check, ChevronDown, Plus } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';

import { Button } from '@/components/ui/button';
import { SearchInput } from '@/components/ui/search-input';
import { SelectParts, SELECT_WIDTHS } from '@/components/ui/select';
import { SettingsRow } from '@/components/ui/settings-rows';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { BotRosterView } from '@/features/bots/BotRosterView';
import { useBotProfiles, type BotProfile } from '@/features/bots/botStore';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { extractIpcError } from '@/utils/ipcError';
import type { PersonalReplyTargetChannel } from '../../../shared/botImConnection';

import { imBotSettings } from './ImBotSection.settings-search';

const TASK_VALUE = 'cindy';
const NEW_VALUE = '__new-buddy';
/** 伙伴超过这个数时列表顶上出搜索框。 */
const SEARCH_THRESHOLD = 8;

export interface ImReplyTarget {
  /** 这台电脑支持「交给伙伴」; 不支持时卡片保持原样。 */
  supported: boolean;
  /** 当前接手的伙伴; null = 开新任务。 */
  companionBotId: string | null;
  /** 接手伙伴的资料(已删除或还没读到时为 null)。 */
  companion: BotProfile | null;
  pending: boolean;
  change(companionBotId: string | null): Promise<void>;
}

function replyTargetApi() {
  const api = (window as { electronAPI?: Partial<Window['electronAPI']> }).electronAPI?.botImConnection;
  return api && typeof api.getPersonalReplyTarget === 'function' && typeof api.setPersonalReplyTarget === 'function'
    ? api
    : null;
}

export function useImReplyTarget(channel: PersonalReplyTargetChannel): ImReplyTarget {
  const { t } = useTranslation();
  const bots = useBotProfiles();
  const [supported] = useState(() => replyTargetApi() !== null);
  const [companionBotId, setCompanionBotId] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  useEffect(() => {
    const api = replyTargetApi();
    if (!api) return;
    let cancelled = false;
    const off = api.onPersonalReplyTargetChanged?.((state) => {
      if (!cancelled && state.channel === channel) setCompanionBotId(state.companionBotId);
    });
    void api.getPersonalReplyTarget!({ channel })
      .then((state) => { if (!cancelled) setCompanionBotId(state.companionBotId); })
      .catch(() => { /* 读不到按开新任务显示; 切换时会报真实原因。 */ });
    return () => { cancelled = true; off?.(); };
  }, [channel]);

  const change = useCallback(async (next: string | null) => {
    const api = replyTargetApi();
    if (!api || pending) return;
    setPending(true);
    try {
      const state = await api.setPersonalReplyTarget!({ channel, companionBotId: next });
      setCompanionBotId(state.companionBotId);
    } catch (error) {
      const ipcError = extractIpcError(error);
      const busy = ipcError?.code === 'PRECONDITION_FAILED'
        && ipcError.message.replace(/^\[PRECONDITION_FAILED\]\s*/, '') === 'PERSONAL_BOT_BUSY';
      toast.error(t(busy
        ? 'settings.imBot.replyTarget.busy'
        : 'settings.imBot.replyTarget.updateFailed'));
    } finally {
      setPending(false);
    }
  }, [channel, pending, t]);

  const companion = companionBotId ? bots.find((bot) => bot.id === companionBotId) ?? null : null;
  return { supported, companionBotId, companion, pending, change };
}

/** 收起态行尾的摘要: 交给伙伴时替代「Agent · 模型」。 */
export function replyTargetSummary(target: ImReplyTarget, t: (key: string, options?: Record<string, unknown>) => string): string | null {
  if (!target.supported || !target.companionBotId) return null;
  return t('settings.imBot.replyTarget.summary', {
    name: target.companion?.name ?? t('settings.imBot.replyTarget.missingCompanion'),
  });
}

const ITEM_CLASS = 'relative flex min-h-8 w-full cursor-pointer select-none items-center gap-2.5 rounded-lg py-1.5 pl-2 pr-7 outline-none data-[disabled]:cursor-default data-[disabled]:opacity-60';
const ITEM_DESCRIPTION = 'whitespace-normal break-words text-12 leading-[1.4] text-[var(--cmd-palette-item-meta)]';

function matches(bot: BotProfile, query: string): boolean {
  const q = query.trim().toLocaleLowerCase();
  return !q || bot.name.toLocaleLowerCase().includes(q) || bot.description.toLocaleLowerCase().includes(q);
}

export function ImReplyTargetField({ target, setting, official = false }: {
  target: ImReplyTarget;
  setting: keyof typeof imBotSettings;
  /** 官方机器人: 交给伙伴后进伙伴那边单独的一条记录, 说明文案不同。 */
  official?: boolean;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const bots = useBotProfiles();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [creating, setCreating] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const selectable = useMemo(() => bots.filter((bot) => (bot.status ?? 'active') === 'active'), [bots]);
  const searchable = selectable.length > SEARCH_THRESHOLD;
  const visible = useMemo(() => selectable.filter((bot) => matches(bot, query)), [selectable, query]);
  // 接手的伙伴已暂停或被删除: 仍显示当前值, 让用户看得见并能改回。
  const unavailable = target.companionBotId && !selectable.some((bot) => bot.id === target.companionBotId)
    ? target.companionBotId
    : null;

  const onOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    if (!next) setQuery('');
  }, []);
  // 打开时 Radix 先把焦点放到选中项; 有搜索框时随后交给搜索框, 直接打字就能筛。
  useEffect(() => {
    if (!open || !searchable) return;
    const frame = requestAnimationFrame(() => searchRef.current?.focus({ preventScroll: true }));
    return () => cancelAnimationFrame(frame);
  }, [open, searchable]);

  if (!target.supported) return null;

  const pick = (value: string) => {
    onOpenChange(false);
    if (value === NEW_VALUE) { setCreating(true); return; }
    const next = value === TASK_VALUE ? null : value;
    if (next !== target.companionBotId) void target.change(next);
  };
  const onSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // 方向键交给列表; 其余按键留在搜索框, 不触发列表的首字母跳转。
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Escape') return;
    event.stopPropagation();
    if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (visible[0]) pick(visible[0].id);
    }
  };

  const name = target.companion?.name ?? t('settings.imBot.replyTarget.missingCompanion');
  const label = t('settings.imBot.replyTarget.label');
  const value = target.companionBotId ?? TASK_VALUE;
  const hint = target.companionBotId
    ? t(official ? 'settings.imBot.replyTarget.companionHintOfficial' : 'settings.imBot.replyTarget.companionHint', { name })
    : t('settings.imBot.replyTarget.cindyHint');

  return (
    <>
      <SettingsRow
        wrap
        title={label}
        hint={hint}
        trailing={
          <SelectParts.Root value={value} open={open} onOpenChange={onOpenChange} onValueChange={pick} disabled={target.pending}>
            <SelectParts.Trigger asChild>
              <Button
                ref={triggerRef}
                data-setting-id={imBotSettings[setting].id}
                pressFeedback={false}
                variant="secondary"
                size="lg"
                aria-label={label}
                title={target.companionBotId ? t('settings.imBot.replyTarget.summary', { name }) : t('settings.imBot.replyTarget.cindy')}
                className={cn(SELECT_WIDTHS.sm, 'min-w-0 max-w-full shrink-0 justify-between gap-2 px-3 font-normal [-webkit-app-region:no-drag]')}
              >
                {target.companion ? <BotAvatar bot={target.companion} size="xs" /> : null}
                <span className="min-w-0 flex-1 truncate text-left">
                  {target.companionBotId ? t('settings.imBot.replyTarget.summary', { name }) : t('settings.imBot.replyTarget.cindy')}
                </span>
                <ChevronDown size={14} className="shrink-0" aria-hidden="true" />
              </Button>
            </SelectParts.Trigger>
            <SelectParts.Portal>
              <SelectParts.Content
                side="bottom"
                align="end"
                className="flex flex-col border border-[var(--border-default)] bg-[var(--surface-elevated)] text-13 text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)] [-webkit-app-region:no-drag]"
              >
                <SelectParts.Viewport className="max-h-[30rem] min-w-0">
                  <SelectParts.Item value={TASK_VALUE} className={ITEM_CLASS}>
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <SelectParts.ItemText>{t('settings.imBot.replyTarget.cindy')}</SelectParts.ItemText>
                      <span className={ITEM_DESCRIPTION}>{t('settings.imBot.replyTarget.cindyDescription')}</span>
                    </span>
                    <SelectParts.ItemIndicator className="absolute right-2 flex"><Check size={14} aria-hidden="true" /></SelectParts.ItemIndicator>
                  </SelectParts.Item>
                  <SelectParts.Separator className="mx-2 my-1 h-px bg-[var(--border-default)]" />
                  <SelectParts.Group>
                    <SelectParts.Label className="px-2 pb-1 pt-1.5 text-12 font-medium text-[var(--cmd-palette-item-meta)]">
                      {t('settings.imBot.replyTarget.group')}
                    </SelectParts.Label>
                    {searchable ? (
                      // 伙伴多时列表会滚动: 搜索框与「新建伙伴…」钉在上下两端, 一直看得见。
                      <div className="sticky top-0 z-10 bg-[var(--surface-elevated)] px-1 pb-1.5 pt-0.5" data-menu-row="skip">
                        <SearchInput
                          surface="panel"
                          inputRef={searchRef}
                          value={query}
                          onChange={setQuery}
                          onKeyDown={onSearchKeyDown}
                          placeholder={t('settings.imBot.replyTarget.searchPlaceholder', { count: selectable.length })}
                          aria-label={t('settings.imBot.replyTarget.searchPlaceholder', { count: selectable.length })}
                        />
                      </div>
                    ) : null}
                    {visible.map((bot) => (
                      <SelectParts.Item key={bot.id} value={bot.id} className={ITEM_CLASS} title={bot.name}>
                        <BotAvatar bot={bot} size="sm" />
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span className="truncate"><SelectParts.ItemText>{bot.name}</SelectParts.ItemText></span>
                          {bot.description.trim() ? <span className={cn(ITEM_DESCRIPTION, 'line-clamp-2')}>{bot.description.trim()}</span> : null}
                        </span>
                        <SelectParts.ItemIndicator className="absolute right-2 flex"><Check size={14} aria-hidden="true" /></SelectParts.ItemIndicator>
                      </SelectParts.Item>
                    ))}
                    {searchable && visible.length === 0 ? (
                      <div className="px-2 py-1.5 text-12 text-[var(--cmd-palette-item-meta)]" data-menu-row="skip">
                        {t('settings.imBot.replyTarget.noMatch', { query: query.trim() })}
                      </div>
                    ) : null}
                    {unavailable ? (
                      <SelectParts.Item value={unavailable} disabled className={ITEM_CLASS}>
                        <span className="min-w-0 flex-1 truncate"><SelectParts.ItemText>{name}</SelectParts.ItemText></span>
                        <SelectParts.ItemIndicator className="absolute right-2 flex"><Check size={14} aria-hidden="true" /></SelectParts.ItemIndicator>
                      </SelectParts.Item>
                    ) : null}
                  </SelectParts.Group>
                  <div className="sticky bottom-0 z-10 bg-[var(--surface-elevated)]">
                    <SelectParts.Separator className="mx-2 my-1 h-px bg-[var(--border-default)]" />
                    {/* 钉住的行盖在滑动高亮层上面, 自己画高亮(同色)。 */}
                    <SelectParts.Item value={NEW_VALUE} className={cn(ITEM_CLASS, 'text-[var(--cmd-palette-item-meta)] data-[highlighted]:bg-[var(--sidebar-item-hover)]')}>
                      <span className="flex size-7 shrink-0 items-center justify-center"><Plus size={14} aria-hidden="true" /></span>
                      <span className="min-w-0 flex-1 truncate"><SelectParts.ItemText>{t('settings.imBot.replyTarget.newBuddy')}</SelectParts.ItemText></span>
                    </SelectParts.Item>
                  </div>
                </SelectParts.Viewport>
              </SelectParts.Content>
            </SelectParts.Portal>
          </SelectParts.Root>
        }
      />
      {target.companion ? (
        // 交给伙伴后模型、权限与记忆都在伙伴设置里改: 紧跟一行直达。
        <SettingsRow
          title={t('settings.imBot.replyTarget.openCompanion', { name })}
          hint={t('settings.imBot.replyTarget.companionSettingsHint')}
          chevron
          onClick={() => navigate(`/bots/${encodeURIComponent(target.companion!.id)}?settings=1`)}
        />
      ) : null}
      {creating ? (
        // 现有的建伙伴对话框; 建好后直接交给它。
        <BotRosterView
          restoreFocus={() => triggerRef.current?.focus()}
          onClose={() => setCreating(false)}
          onCreated={(bot) => { void target.change(bot.id); }}
        />
      ) : null}
    </>
  );
}
