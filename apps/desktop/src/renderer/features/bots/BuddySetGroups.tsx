import { useEffect, useMemo, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { ChevronDown, ChevronRight, Pencil, Plus, Trash2, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import {
  assignBuddyToSet,
  BUDDY_SET_LIMIT,
  buddySetIdForBuddy,
  createBuddySet,
  deleteBuddySet,
  removeBuddyFromSet,
  renameBuddySet,
  setBuddySetCollapsed,
  type BuddyRosterRow,
  type BuddySetsState,
  type BuddySet,
} from '@cindy/maker-shared/buddy-sets';
import { SectionCollapse } from '@/features/cc-agent/sidebar/SectionCollapse';
import { Tip } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { FormField } from '@/components/ui/form-field';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { remoteBotKey } from './remoteBotRoster';

/**
 * 「伙伴集」:侧栏「伙伴」段里用户命名、可折叠的展示容器。只收伙伴私聊行,
 * 群聊 / 任务 / Cindy 设备行永远留在平铺区(partitionBuddyRoster 的 kind 守卫)。
 * 点容器里的伙伴仍是原来的私聊路由,不产生新 Session、不改伙伴资料。
 * 文案为稳定 i18n key,12 语言与 glossary 词条由 LQA 助手补(见 PR 说明)。
 */

/** Structural view of a sidebar chat row; the real union is wider (pinned/activityAt). */
export interface BuddySetChatEntry {
  kind: 'bot' | 'group' | 'cindy';
  bot?: { id: string; name: string; deviceId?: string; deviceName?: string };
  group?: { id: string; name: string };
}

export interface BuddySetRosterItem<T> extends BuddyRosterRow {
  entry: T;
  name: string;
  /** Computer name for same-name device-level buddies in the member picker. */
  device?: string;
}

/** Stable roster key: local buddy id, or host-scoped key for another computer's buddy. */
export function toBuddySetRosterItem<T extends BuddySetChatEntry>(entry: T): BuddySetRosterItem<T> {
  if (entry.kind === 'group') {
    return { entry, id: `group:${entry.group!.id}`, kind: 'group', name: entry.group!.name };
  }
  if (entry.kind === 'cindy') {
    return { entry, id: 'cindy-devices', kind: 'device', name: '' };
  }
  const bot = entry.bot!;
  return {
    entry,
    id: 'deviceId' in bot ? remoteBotKey({ id: bot.id, deviceId: bot.deviceId! }) : bot.id,
    kind: 'buddy',
    name: bot.name,
  };
}

/** Only same-name device-level buddies need a computer name to stay distinct in the picker. */
export function labelAmbiguousBuddySetCandidates<T extends BuddySetChatEntry>(
  items: readonly BuddySetRosterItem<T>[],
  deviceLabel: (device: { deviceId: string; name: string }) => string,
): BuddySetRosterItem<T>[] {
  const nameKey = (name: string) => name.normalize('NFKC').toLocaleLowerCase();
  const counts = new Map<string, number>();
  for (const item of items) {
    if (item.kind !== 'buddy') continue;
    const key = nameKey(item.name);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return items.map((item) => {
    if (item.kind !== 'buddy' || (counts.get(nameKey(item.name)) ?? 0) < 2) return item;
    const bot = item.entry.bot;
    if (!bot?.deviceId) return item;
    const device = deviceLabel({ deviceId: bot.deviceId, name: bot.deviceName ?? '' });
    return device ? { ...item, device } : item;
  });
}

/** Stable i18n keys resolved from all supported Desktop locales. */
export function buddySetCopy(t: TFunction) {
  return {
    new: t('bots.buddySets.new'),
    rename: t('bots.buddySets.rename'),
    delete: t('bots.buddySets.deleteBuddySet'),
    addBuddy: t('bots.buddySets.addBuddy'),
    nameLabel: t('bots.buddySets.nameLabel'),
    namePlaceholder: t('bots.buddySets.namePlaceholder'),
    createTitle: t('bots.buddySets.createTitle'),
    renameTitle: t('bots.buddySets.renameTitle'),
    createAction: t('bots.buddySets.createAction'),
    saveAction: t('bots.buddySets.saveAction'),
    cancel: t('bots.buddySets.cancel'),
    loadFailed: t('bots.buddySets.loadFailed'),
    saveFailed: t('bots.buddySets.saveFailed'),
    retry: t('bots.buddySets.retry'),
    retrySave: t('bots.buddySets.retrySave'),
    collapse: t('bots.buddySets.collapse'),
    expand: t('bots.buddySets.expand'),
    actions: t('bots.buddySets.actions'),
  };
}

/** Renders only the set containers; flat rows stay in the section's existing list. */
export function BuddySetGroups<T extends BuddySetChatEntry>({
  groups, candidates, buddySets, renderEntry, onChange, onNewSet, onRename,
}: {
  groups: ReadonlyArray<{ set: BuddySet; rows: BuddySetRosterItem<T>[] }>;
  candidates: readonly BuddySetRosterItem<T>[];
  buddySets: BuddySetsState;
  renderEntry: (entry: T) => React.ReactNode;
  onChange: (change: (current: BuddySetsState) => BuddySetsState) => void;
  onNewSet: (opener: HTMLElement | null) => void;
  onRename: (buddySetId: string, name: string, opener: HTMLElement | null) => void;
}) {
  const { t } = useTranslation();
  const copy = buddySetCopy(t);
  const buddies = useMemo(() => candidates.filter((item) => item.kind === 'buddy'), [candidates]);
  const actionTriggers = useRef(new Map<string, HTMLButtonElement>());
  if (groups.length === 0) return null;

  return (
    <>
      {groups.map(({ set, rows }) => {
        const collapsed = set.collapsed === true;
        const Chevron = collapsed ? ChevronRight : ChevronDown;
        // One set-scoped label feeds both the accessible name and the visible Tip:
        // with several sets, a generic "Buddy set actions" cannot tell a screen
        // reader user which set the fold or the action menu belongs to.
        const actionsLabel = `${set.name}, ${copy.actions}`;
        return (
          <div key={`buddy-set:${set.buddySetId}`} data-buddy-set-id={set.buddySetId}>
            <div className="group/buddy-set flex h-6 items-center gap-1 pr-1 pl-3">
              <button
                type="button"
                aria-expanded={!collapsed}
                aria-label={`${set.name}, ${collapsed ? copy.expand : copy.collapse}`}
                onClick={() => onChange((current) => setBuddySetCollapsed(current, set.buddySetId, !collapsed))}
                className="flex min-w-0 flex-1 items-center gap-1 rounded-lg text-left text-11 font-medium text-[var(--sidebar-list-muted)] transition-colors hover:text-[var(--sidebar-nav-text)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
              >
                <Chevron size={12} strokeWidth={2} />
                <span className="min-w-0 truncate">{set.name}</span>
                <span className="shrink-0 tabular-nums">{set.buddyIds.length}</span>
              </button>
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Tip text={actionsLabel} side="bottom" ref={(node) => {
                    const trigger = node instanceof HTMLButtonElement ? node : null;
                    if (trigger) actionTriggers.current.set(set.buddySetId, trigger);
                    else actionTriggers.current.delete(set.buddySetId);
                  }}>
                    <button
                      type="button"
                      aria-label={actionsLabel}
                      className="flex h-5 w-5 shrink-0 items-center justify-center rounded-lg text-[var(--sidebar-list-muted)] opacity-0 transition-colors hover:text-[var(--sidebar-nav-text)] focus:opacity-100 group-hover/buddy-set:opacity-100 data-[state=open]:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
                    >
                      <Pencil size={12} strokeWidth={2} />
                    </button>
                  </Tip>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <Users size={14} className="mr-2" />
                      {copy.addBuddy}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-h-72 max-w-64 overflow-y-auto">
                      {buddies.length === 0 ? (
                        <DropdownMenuItem disabled>{copy.addBuddy}</DropdownMenuItem>
                      ) : buddies.map((buddy) => {
                        const checked = buddySetIdForBuddy(buddySets, buddy.id) === set.buddySetId;
                        const label = [buddy.name, buddy.device].filter(Boolean).join(' · ');
                        return (
                          <DropdownMenuCheckboxItem
                            key={buddy.id}
                            className={buddy.device ? 'h-auto min-h-8 items-start' : undefined}
                            textValue={label}
                            aria-label={label}
                            checked={checked}
                            onCheckedChange={() => onChange((current) => checked
                              ? removeBuddyFromSet(current, buddy.id)
                              : assignBuddyToSet(current, buddy.id, set.buddySetId))}
                          >
                            <span className="min-w-0 flex-1">
                              <span className="block truncate" title={buddy.name}>{buddy.name}</span>
                              {buddy.device ? <span className="block truncate text-xs text-[var(--cmd-palette-item-meta)]"
                                title={buddy.device}>{buddy.device}</span> : null}
                            </span>
                          </DropdownMenuCheckboxItem>
                        );
                      })}
                    </DropdownMenuSubContent>
                  </DropdownMenuSub>
                  <DropdownMenuItem onSelect={() => onRename(set.buddySetId, set.name,
                    actionTriggers.current.get(set.buddySetId) ?? null)}>
                    <Pencil size={14} className="mr-2" />
                    {copy.rename}
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => onNewSet(actionTriggers.current.get(set.buddySetId) ?? null)}
                    disabled={buddySets.sets.length >= BUDDY_SET_LIMIT}>
                    <Plus size={14} className="mr-2" />
                    {copy.new}
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="danger"
                    onSelect={() => onChange((current) => deleteBuddySet(current, set.buddySetId))}
                  >
                    <Trash2 size={14} className="mr-2" />
                    {copy.delete}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
            <SectionCollapse collapsed={collapsed}>
              <div className="flex flex-col gap-0.5">
                {rows.map((item) => renderEntry(item.entry))}
              </div>
            </SectionCollapse>
          </div>
        );
      })}
    </>
  );
}

/** Name dialog for creating or renaming a buddy set (Radix Dialog + standard controls). */
export interface BuddySetNameDialogFailure {
  message: string;
  retryLabel: string;
}

export function BuddySetNameDialog({ open, initialName, failure, onOpenChange, onSubmit, onCloseAutoFocus }: {
  open: boolean;
  initialName: string;
  /** A local read/write failure stays visible and actionable inside the modal. */
  failure?: BuddySetNameDialogFailure | null;
  onOpenChange: (open: boolean) => void;
  onSubmit: (name: string) => boolean | void;
  /** The controlled dialog has no trigger, so the caller restores the opener. */
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  const copy = buddySetCopy(t);
  const [name, setName] = useState(initialName);
  // The caller keeps a stable key for "new", so remounting is not enough to
  // clear the previous draft: reset it whenever a new request opens.
  useEffect(() => { if (open) setName(initialName); }, [open, initialName]);
  const save = () => {
    const trimmed = name.trim();
    if (trimmed) onSubmit(trimmed);
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-[70]" />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-[71] m-auto flex h-fit max-h-[85vh] w-[min(400px,calc(100vw-32px))] flex-col gap-3 p-4 outline-none"
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            // Escape during CJK composition only cancels the candidate; the
            // naming draft and its pending request must stay open.
            if (event.isComposing || event.keyCode === 229) event.preventDefault();
          }}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
            {initialName ? copy.renameTitle : copy.createTitle}
          </Dialog.Title>
          <form
            className="flex flex-col gap-3"
            onSubmit={(event) => { event.preventDefault(); save(); }}
          >
            <FormField label={copy.nameLabel} required error={failure ? (
              <span role="alert" data-testid="buddy-set-name-error">{failure.message}</span>
            ) : undefined}>
              {(control) => (
                <Input
                  {...control}
                  value={name}
                  onChange={setName}
                  maxLength={80}
                  placeholder={copy.namePlaceholder}
                />
              )}
            </FormField>
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="secondary" onClick={() => onOpenChange(false)}>
                {copy.cancel}
              </Button>
              {failure ? <Button type="button" size="sm" compact variant="secondary"
                disabled={!name.trim()} data-testid="buddy-set-name-retry" onClick={save}>
                {failure.retryLabel}
              </Button> : null}
              <Button type="submit" disabled={!name.trim()}>
                {initialName ? copy.saveAction : copy.createAction}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export { createBuddySet, renameBuddySet };
