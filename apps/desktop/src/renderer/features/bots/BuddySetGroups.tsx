import { useEffect, useRef, useState } from 'react';
import type { TFunction } from 'i18next';
import { ChevronDown, ChevronRight, Pencil, Plus, Trash2, Users } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import * as Dialog from '@radix-ui/react-dialog';
import {
  assignBuddyToSet,
  BUDDY_SET_LIMIT,
  BUDDY_SET_MEMBER_LIMIT,
  buddySetIdForBuddy,
  buddySetMemberLabels,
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
import { botRosterLabel } from '../../../shared/botCreation';
import type { BotProfile } from './botStore';
import { isCindyDeviceBot } from './cindyDeviceRoster';
import { remoteBotKey } from './remoteBotRoster';

export interface BuddySetChatEntry {
  kind: 'bot' | 'group' | 'cindy';
  bot?: { id: string; name: string; templateId?: string; deviceId?: string; deviceName?: string };
  group?: { id: string; name: string };
}

export interface BuddySetRosterItem<T> extends BuddyRosterRow {
  entry: T;
  name: string;
  device?: string;
}

export function createBuddySetRosterMapper(cindyIds: ReadonlySet<string>) {
  return function toBuddySetRosterItem<T extends BuddySetChatEntry>(entry: T): BuddySetRosterItem<T> {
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
      kind: cindyIds.has(bot.id) || isCindyDeviceBot(bot) ? 'device' : 'buddy',
      name: bot.name,
    };
  };
}

export function labelBuddySetCandidates<T extends BuddySetChatEntry>(
  items: readonly BuddySetRosterItem<T>[],
  localRoster: readonly Pick<BotProfile, 'id' | 'name' | 'createdAt'>[],
  deviceLabel: (device: { deviceId: string; name: string }) => string,
): BuddySetRosterItem<T>[] {
  const labels = buddySetMemberLabels(items.flatMap((item) => {
    const bot = item.entry.bot;
    return item.kind === 'buddy' && bot
      ? [{ id: item.id, name: item.name, deviceId: bot.deviceId, deviceName: bot.deviceName }]
      : [];
  }), deviceLabel);
  return items.map((item) => {
    const bot = item.entry.bot;
    if (item.kind !== 'buddy' || !bot) return item;
    if (!('deviceId' in bot)) return { ...item, name: botRosterLabel(bot, localRoster) };
    return { ...item, ...labels.get(item.id) };
  });
}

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
    limitReached: t('bots.buddySets.limitReached'),
    retry: t('bots.buddySets.retry'),
    retrySave: t('bots.buddySets.retrySave'),
    collapse: t('bots.buddySets.collapse'),
    expand: t('bots.buddySets.expand'),
    actions: t('bots.buddySets.actions'),
  };
}

export function BuddySetGroups<T extends BuddySetChatEntry>({
  groups, getCandidates, buddySets, renderEntry, onChange, onNewSet, onRename, onFocusFallback,
}: {
  groups: ReadonlyArray<{ set: BuddySet; rows: BuddySetRosterItem<T>[] }>;
  getCandidates: () => readonly BuddySetRosterItem<T>[];
  buddySets: BuddySetsState;
  renderEntry: (entry: T) => React.ReactNode;
  onChange: (change: (current: BuddySetsState) => BuddySetsState) => void;
  onNewSet: (opener: HTMLElement | null) => void;
  onRename: (buddySetId: string, name: string, opener: HTMLElement | null) => void;
  onFocusFallback: () => void;
}) {
  const { t } = useTranslation();
  const copy = buddySetCopy(t);
  const actionTriggers = useRef(new Map<string, HTMLButtonElement>());
  if (groups.length === 0) return null;

  return (
    <>
      {groups.map(({ set, rows }) => {
        const collapsed = set.collapsed === true;
        const Chevron = collapsed ? ChevronRight : ChevronDown;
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
                <DropdownMenuContent align="end" onCloseAutoFocus={(event) => {
                  if (actionTriggers.current.get(set.buddySetId)?.isConnected) return;
                  event.preventDefault();
                  if (document.activeElement === document.body) onFocusFallback();
                }}>
                  <DropdownMenuSub>
                    <DropdownMenuSubTrigger>
                      <Users size={14} className="mr-2" />
                      {copy.addBuddy}
                    </DropdownMenuSubTrigger>
                    <DropdownMenuSubContent className="max-h-72 max-w-64 overflow-y-auto">
                      <BuddySetMemberItems set={set} buddySets={buddySets} getCandidates={getCandidates}
                        emptyLabel={copy.addBuddy} onChange={onChange} />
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

function BuddySetMemberItems({ set, buddySets, getCandidates, emptyLabel, onChange }: {
  set: BuddySet;
  buddySets: BuddySetsState;
  getCandidates: () => readonly BuddySetRosterItem<BuddySetChatEntry>[];
  emptyLabel: string;
  onChange: (change: (current: BuddySetsState) => BuddySetsState) => void;
}) {
  const buddies = getCandidates().filter((item) => item.kind === 'buddy');
  if (buddies.length === 0) return <DropdownMenuItem disabled>{emptyLabel}</DropdownMenuItem>;
  const full = set.buddyIds.length >= BUDDY_SET_MEMBER_LIMIT;
  return buddies.map((buddy) => {
    const checked = buddySetIdForBuddy(buddySets, buddy.id) === set.buddySetId;
    const label = [buddy.name, buddy.device].filter(Boolean).join(' · ');
    return (
      <DropdownMenuCheckboxItem
        key={buddy.id}
        className={buddy.device ? 'h-auto min-h-8 items-start' : undefined}
        textValue={label}
        aria-label={label}
        checked={checked}
        disabled={full && !checked}
        onCheckedChange={() => onChange((current) => {
          if (!checked) return assignBuddyToSet(current, buddy.id, set.buddySetId);
          return current.sets.some((target) => target.buddySetId === set.buddySetId && target.buddyIds.includes(buddy.id))
            ? removeBuddyFromSet(current, buddy.id)
            : current;
        })}
      >
        <span className="min-w-0 flex-1">
          <span className="block truncate" title={buddy.name}>{buddy.name}</span>
          {buddy.device ? <span className="block truncate text-xs text-[var(--cmd-palette-item-meta)]"
            title={buddy.device}>{buddy.device}</span> : null}
        </span>
      </DropdownMenuCheckboxItem>
    );
  });
}

export interface BuddySetNameDialogFailure {
  message: string;
  retryLabel: string;
}

export function BuddySetNameDialog({ open, initialName, failure, atLimit = false, onOpenChange, onSubmit, onCloseAutoFocus }: {
  open: boolean;
  initialName: string;
  failure?: BuddySetNameDialogFailure | null;
  atLimit?: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (name: string) => boolean | void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  const copy = buddySetCopy(t);
  const [name, setName] = useState(initialName);
  useEffect(() => { if (open) setName(initialName); }, [open, initialName]);
  const error = atLimit ? copy.limitReached : failure?.message;
  const canSave = !atLimit && name.trim().length > 0;
  const save = () => {
    if (canSave) onSubmit(name.trim());
  };
  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(400px,calc(100vw-32px))] flex-col gap-3 p-4 outline-none"
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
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
            <FormField label={copy.nameLabel} required error={error ? (
              <span role="alert" data-testid="buddy-set-name-error">{error}</span>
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
              {failure && !atLimit ? <Button type="button" size="sm" compact variant="secondary"
                disabled={!canSave} data-testid="buddy-set-name-retry" onClick={save}>
                {failure.retryLabel}
              </Button> : null}
              <Button type="submit" disabled={!canSave}>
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
