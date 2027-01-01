import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerIdCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import { BOT_GROUP_NAME_MAX_CHARS } from '../../../shared/botGroupChat';
import { BotAvatar } from './BotAvatar';
import { botGroupApi, refreshBotGroups } from './botGroupStore';
import { BOT_GROUP_MAX_MEMBERS, BOT_GROUP_MIN_MEMBERS, botGroupErrorKey } from './botGroupPresentation';
import { useBotProfiles, type BotProfile } from './botStore';
import { Checkbox } from '@/components/ui/checkbox';

function pickableBots(bots: readonly BotProfile[]): BotProfile[] {
  return bots
    .filter((bot) => bot.status !== 'archived' && bot.status !== 'deleting')
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
}

export function isSelectable(bot: Pick<BotProfile, 'status' | 'enabled'>): boolean {
  return (bot.status ?? 'active') === 'active' && bot.enabled !== false;
}

export function BotGroupCreateDialog({
  privateChatBotId,
  onOpenChange,
  onCreated,
}: {
  privateChatBotId?: string;
  onOpenChange: (open: boolean) => void;
  onCreated: (groupId: string, serverBacked: boolean) => void;
}) {
  const { t } = useTranslation();
  const bots = useBotProfiles();
  const [groupMode, setGroupMode] = useState<'loading' | 'shared' | 'local' | 'unavailable'>(privateChatBotId ? 'shared' : 'loading');
  const [statusAttempt, setStatusAttempt] = useState(0);
  const showMemberPicker = groupMode === 'local';
  const candidates = useMemo(() => showMemberPicker ? pickableBots(bots) : [], [bots, showMemberPicker]);
  const selectableCount = candidates.filter(isSelectable).length;
  useEffect(() => {
    if (privateChatBotId) return;
    let disposed = false;
    const owner = getDataOwnerGeneration();
    const settle = (mode: 'shared' | 'local' | 'unavailable') => {
      if (disposed) return;
      if (isDataOwnerGenerationCurrent(owner)) setGroupMode(mode);
      else setStatusAttempt(attempt => attempt + 1);
    };
    void (async () => {
      try {
        const status = await botGroupApi()?.chatServer?.status();
        settle(status?.enabled ? 'shared' : 'local');
      } catch {
        settle('unavailable');
      }
    })();
    return () => { disposed = true; };
  }, [privateChatBotId, statusAttempt]);
  const [name, setName] = useState('');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [nameError, setNameError] = useState(false);
  const [membersError, setMembersError] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const submittingOwner = useRef<ReturnType<typeof getDataOwnerGeneration> | null>(null);
  useEffect(() => {
    const stop = subscribeDataOwnerGeneration(() => {
      const owner = submittingOwner.current;
      if (owner && !isDataOwnerIdCurrent(owner)) submittingOwner.current = null;
    });
    return () => {
      submittingOwner.current = null;
      stop();
    };
  }, []);
  const nameInputRef = useRef<HTMLInputElement>(null);
  const firstMemberRef = useRef<HTMLInputElement>(null);

  const orderedSelection = privateChatBotId ? [privateChatBotId] : candidates
    .filter((bot) => selectedIds.includes(bot.id))
    .map((bot) => bot.id);
  const atLimit = orderedSelection.length >= BOT_GROUP_MAX_MEMBERS;

  const toggle = (botId: string) => {
    setSubmitError(null);
    setSelectedIds((current) => {
      if (current.includes(botId)) return current.filter((id) => id !== botId);
      if (current.length >= BOT_GROUP_MAX_MEMBERS) return current;
      return [...current, botId];
    });
    setMembersError(false);
  };

  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busyRef.current || groupMode === 'loading' || groupMode === 'unavailable') return;
    const trimmed = name.trim();
    const nameInvalid = trimmed.length === 0;
    const membersInvalid = showMemberPicker &&
      (orderedSelection.length < BOT_GROUP_MIN_MEMBERS || orderedSelection.length > BOT_GROUP_MAX_MEMBERS);
    setNameError(nameInvalid);
    setMembersError(membersInvalid);
    if (nameInvalid) {
      nameInputRef.current?.focus();
      return;
    }
    if (membersInvalid) {
      firstMemberRef.current?.focus();
      return;
    }
    const api = botGroupApi();
    busyRef.current = true;
    setBusy(true);
    setSubmitError(null);
    const owner = getDataOwnerGeneration();
    submittingOwner.current = owner;
    const current = () => submittingOwner.current === owner
      && (isDataOwnerGenerationCurrent(owner) || (owner.dataOwnerId !== null && isDataOwnerIdCurrent(owner)));
    try {
      if (!api) throw new Error('Bot group IPC is unavailable');
      if (privateChatBotId) {
        const status = await api.chatServer?.status();
        if (!current()) return;
        if (!status?.enabled) {
          setSubmitError(t('bots.groupChat.errors.chatUnavailable'));
          return;
        }
      }
      const result = await api.createBotGroup({ name: trimmed, botIds: orderedSelection });
      if (!current()) return;
      if (!result.ok) {
        setSubmitError(t(botGroupErrorKey(result.errorCode, 'bots.groupChat.create.failed')));
        return;
      }
      refreshBotGroups();
      onCreated(result.groupId, groupMode === 'shared');
    } catch {
      if (current()) setSubmitError(t('bots.groupChat.create.failed'));
    } finally {
      submittingOwner.current = null;
      busyRef.current = false;
      setBusy(false);
    }
  };

  const membersHint = selectableCount < BOT_GROUP_MIN_MEMBERS
    ? t('bots.groupChat.create.notEnoughBots', { min: BOT_GROUP_MIN_MEMBERS })
    : undefined;

  return (
    <Dialog.Root open onOpenChange={(open) => !busyRef.current && onOpenChange(open)}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.keyCode === 229 || busyRef.current) event.preventDefault();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            nameInputRef.current?.focus();
          }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(460px,calc(100vw-32px))] flex-col p-4 outline-none"
        >
          <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)} noValidate>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">
              {t('bots.groupChat.create.title')}
            </Dialog.Title>
            <Dialog.Description className={showMemberPicker ? 'mt-1 text-13 leading-normal text-[var(--confirm-desc)]' : 'sr-only'}>
              {t(showMemberPicker ? 'bots.groupChat.create.description' : 'bots.groupChat.server.createDescription')}
            </Dialog.Description>

            <div className="mt-4 -mx-1 -mb-1 flex min-h-0 flex-col gap-4 overflow-y-auto px-1 pb-1">
              <FormField
                label={t('bots.groupChat.nameLabel')}
                error={nameError ? t('bots.groupChat.create.nameRequired') : undefined}
                required
              >
                {(control) => (
                  <Input
                    {...control}
                    inputRef={nameInputRef}
                    size="md"
                    value={name}
                    maxLength={BOT_GROUP_NAME_MAX_CHARS}
                    placeholder={t('bots.groupChat.create.namePlaceholder')}
                    onChange={(value) => {
                      setName(value);
                      if (value.trim()) setNameError(false);
                      setSubmitError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) {
                        event.preventDefault();
                      }
                    }}
                  />
                )}
              </FormField>

              {showMemberPicker && <div className="flex min-w-0 flex-col gap-2">
                <div className="flex items-center justify-between gap-2">
                  <span
                    id="bot-group-create-members-label"
                    className="text-13 font-medium text-[var(--settings-section-title)]"
                  >
                    {t('bots.groupChat.create.membersLabel')}
                  </span>
                  <span className="text-12 tabular-nums text-[var(--text-tertiary)]">
                    {t('bots.groupChat.create.selectedCount', {
                      count: orderedSelection.length,
                      max: BOT_GROUP_MAX_MEMBERS,
                    })}
                  </span>
                </div>
                {candidates.length > 0 ? (
                  <div
                    role="group"
                    aria-labelledby="bot-group-create-members-label"
                    aria-describedby="bot-group-create-members-feedback"
                    className="flex max-h-72 flex-col gap-0.5 overflow-y-auto rounded-xl border border-[var(--border-default)] p-1"
                  >
                    {candidates.map((bot, index) => {
                      const checked = selectedIds.includes(bot.id);
                      const selectable = isSelectable(bot);
                      const disabled = busy || !selectable || (!checked && atLimit);
                      return (
                        <label
                          key={bot.id}
                          className={cn(
                            'flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-13 text-[var(--text-primary)] transition-colors',
                            disabled ? 'cursor-not-allowed' : 'cursor-pointer hover:bg-[var(--model-item-hover)]',
                            !selectable && 'opacity-60',
                          )}
                        >
                          <BotAvatar bot={bot} size="sm" />
                          <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                          {!selectable ? (
                            <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
                              {t(
                                bot.status === 'paused'
                                  ? 'bots.groupChat.memberStatus.paused'
                                  : 'bots.groupChat.memberStatus.unavailable',
                              )}
                            </span>
                          ) : null}
                          <Checkbox
                            ref={index === 0 ? firstMemberRef : undefined}
                            checked={checked}
                            disabled={disabled}
                            onChange={() => toggle(bot.id)}
                          />
                        </label>
                      );
                    })}
                  </div>
                ) : null}
                <div id="bot-group-create-members-feedback" className="text-12 leading-snug">
                  {membersHint ? <p className="text-[var(--form-field-hint)]">{membersHint}</p> : null}
                  <p aria-live="polite" className="text-[var(--error-fg)]">
                    {membersError
                      ? t('bots.groupChat.create.minMembers', { min: BOT_GROUP_MIN_MEMBERS })
                      : null}
                  </p>
                </div>
              </div>}
            </div>

            {groupMode === 'unavailable' && (
              <div className="mt-2 flex flex-wrap items-center gap-2">
                <p role="alert" className="text-12 text-[var(--error-fg)]">{t('bots.groupChat.errors.chatUnavailable')}</p>
                <Button type="button" variant="secondary" size="sm" onClick={() => {
                  setGroupMode('loading');
                  setStatusAttempt(attempt => attempt + 1);
                }}>
                  {t('commonUi.retry')}
                </Button>
              </div>
            )}
            {submitError ? (
              <p role="alert" className="mt-2 text-12 text-[var(--error-fg)]">
                {submitError}
              </p>
            ) : null}

            <div className="mt-5 flex shrink-0 flex-wrap justify-end gap-2.5">
              <Dialog.Close asChild>
                <Button type="button" variant="secondary" palette="confirmation" size="lg" disabled={busy}>
                  {t('bots.cancel')}
                </Button>
              </Dialog.Close>
              <Button type="submit" variant="cta" palette="confirmation" size="lg" loading={busy} disabled={groupMode === 'loading' || groupMode === 'unavailable'}>
                {t('bots.groupChat.create.submit')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
