import { useEffect, useMemo, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { ArrowLeft, AtSign, Copy, Folder, Plus, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { matchPath, useLocation, useNavigate, useSearchParams } from 'react-router-dom';

import { useAskRepositoryTrust } from '@/hooks/useAskRepositoryTrust';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { toast } from '@/lib/toast';
import { SettingsDrawerScope } from '@/components/ui/settings-rows';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { cn } from '@/lib/utils';
import {
  BOT_GROUP_NAME_MAX_CHARS,
  type BotGroupMemberView,
  type BotGroupMutationResult,
  type BotGroupReplyMode,
  type BotGroupSpeakingMode,
  type BotGroupSummary,
} from '../../../shared/botGroupChat';
import { focusBotGroupMemberComposer, mentionBotGroupMember } from './botGroupTextInput';
import { GroupMaskSettings } from './GroupMaskSettings';
import { GROUP_MASK_SETTINGS_PARAM, useGroupMaskControls } from './groupMaskPresentation';
import { ChatGroupSettings, chatGroupSettingsPageTitle, resolveChatGroupSettingsPage } from './ChatGroupSettings';
import { newerGroupSummary, withBotGroupMembership } from './botGroupRouteDetail';
import { BotAvatar } from './BotAvatar';
import { BotGroupAvatarStack } from './BotGroupAvatars';
import {
  BOT_GROUP_MAX_MEMBERS,
  BOT_GROUP_MIN_MEMBERS,
  BOT_GROUP_SETTINGS_PAGE_PARAM,
  BOT_GROUP_SETTINGS_PARAM,
  botGroupErrorKey,
  botGroupPathBasename,
  isActiveBotGroupMember,
} from './botGroupPresentation';
import { botGroupApi, refreshBotGroups, useBotGroupList } from './botGroupStore';
import { useBotProfiles } from './botStore';
import { useCompanionCloud } from './companionCloudStore';
import { isKeptLocal } from './companionCloudPresentation';

export function BotGroupSettingsDrawer({ detail }: { detail?: BotGroupSummary | null }) {
  const { t } = useTranslation();
  const location = useLocation();
  const [searchParams, setSearchParams] = useSearchParams();
  const match = matchPath('/bots/groups/:groupId', location.pathname);
  const { groups } = useBotGroupList();
  const listed = groups.find(candidate => candidate.id === match?.params.groupId) ?? null;
  const shown = detail?.id === match?.params.groupId ? detail : null;
  const group = useMemo(() => {
    if (!shown) return listed;
    if (!listed || newerGroupSummary(shown, listed)) return shown;
    return withBotGroupMembership(listed, shown);
  }, [listed, shown]);
  const mask = useGroupMaskControls(group?.id);
  const maskOpen = !!mask && searchParams.get(GROUP_MASK_SETTINGS_PARAM) === '1';
  const page = group && !maskOpen ? resolveChatGroupSettingsPage(group, searchParams.get(BOT_GROUP_SETTINGS_PAGE_PARAM)) : null;
  const subpage = maskOpen || !!page;
  const back = () => setSearchParams(current => {
    const next = new URLSearchParams(current);
    next.delete(GROUP_MASK_SETTINGS_PARAM);
    next.delete(BOT_GROUP_SETTINGS_PAGE_PARAM);
    return next;
  }, { replace: true });
  const open = searchParams.get(BOT_GROUP_SETTINGS_PARAM) === '1' && group !== null;
  const pendingMentionFocusRef = useRef(false);
  useEffect(() => {
    if (open) pendingMentionFocusRef.current = false;
  }, [open]);

  const close = () => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.delete(BOT_GROUP_SETTINGS_PARAM);
        next.delete(GROUP_MASK_SETTINGS_PARAM);
        next.delete(BOT_GROUP_SETTINGS_PAGE_PARAM);
        return next;
      },
      { replace: true },
    );
  };

  const handleMentionMember = (member: BotGroupMemberView) => {
    if (!group) return;
    mentionBotGroupMember(group.id, member.botId);
    pendingMentionFocusRef.current = true;
    close();
  };

  if (!group) return null;

  return (
    <Dialog.Root open={open} onOpenChange={(next) => !next && close()}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal">
          <Dialog.Content
            aria-describedby={undefined}
            onCloseAutoFocus={(event) => {
              if (!pendingMentionFocusRef.current) return;
              pendingMentionFocusRef.current = false;
              event.preventDefault();
              focusBotGroupMemberComposer(group.id);
            }}
            onEscapeKeyDown={(event) => {
              if (event.isComposing || event.keyCode === 229) event.preventDefault();
              else if (subpage) { event.preventDefault(); back(); }
            }}
            className="fixed inset-y-0 right-0 z-float flex w-full max-w-md flex-col border-l border-[var(--border-default)] bg-[var(--surface)] outline-none"
            style={WINDOW_NO_DRAG_STYLE}
          >
            <header className={cn('flex h-14 shrink-0 items-center justify-between gap-1 border-b border-[var(--border-default)] pr-3', subpage ? 'pl-2.5' : 'pl-5')}>
              {subpage && <Tip text={t('bots.groupChat.server.settings.back')}>
                <button type="button" onClick={back} aria-label={t('bots.groupChat.server.settings.back')}
                  className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--text-secondary)] outline-none hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"><ArrowLeft size={18} /></button>
              </Tip>}
              <Dialog.Title className="min-w-0 flex-1 truncate text-15 font-medium text-[var(--text-primary)]">
                {maskOpen ? t('bots.groupChat.mask.title') : page ? chatGroupSettingsPageTitle(page, t) : t('bots.groupChat.settings.title')}
              </Dialog.Title>
              <Tip text={t('bots.close')}>
                <Dialog.Close
                  className="flex h-9 w-9 items-center justify-center rounded-full text-[var(--text-tertiary)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)]"
                  aria-label={t('bots.close')}
                >
                  <X size={17} />
                </Dialog.Close>
              </Tip>
            </header>
            <SettingsDrawerScope>
            <div className={maskOpen ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
            {group.serverBacked ? <ChatGroupSettings key={group.id} group={group} onMentionMember={handleMentionMember} /> : <BotGroupSettingsBody key={group.id} group={group} onMentionMember={handleMentionMember} />}
            </div>
            {maskOpen && <GroupMaskSettings groupId={group.id} />}
            </SettingsDrawerScope>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function BotGroupSettingsBody({ group, onMentionMember }: { group: BotGroupSummary; onMentionMember?: (member: BotGroupMemberView) => void }) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const { confirm } = useConfirmDialog();
  const bots = useBotProfiles();
  const cloud = useCompanionCloud();
  const [name, setName] = useState(group.name);
  const [nameError, setNameError] = useState<string | null>(null);
  const [membersError, setMembersError] = useState<string | null>(null);
  const [replyModeError, setReplyModeError] = useState<string | null>(null);
  const [speakingModeError, setSpeakingModeError] = useState<string | null>(null);
  const [projectDirError, setProjectDirError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [busy, setBusy] = useState<
    'members' | 'projectDir' | 'replyMode' | 'speakingMode' | 'delete' | null
  >(null);
  const [picking, setPicking] = useState(false);
  const [memberMenu, setMemberMenu] = useState<{ member: BotGroupMemberView; x: number; y: number } | null>(null);
  const nameFocusedRef = useRef(false);
  const nameSaveRef = useRef({
    saving: false, inFlight: null as string | null, pending: null as string | null,
    value: group.name, committed: group.name, groupId: group.id, mounted: true, stale: new Set<string>(),
  });
  nameSaveRef.current.groupId = group.id;
  const updateName = (value: string) => { nameSaveRef.current.value = value; setName(value); };

  useEffect(() => {
    const state = nameSaveRef.current;
    state.mounted = true;
    return () => { state.mounted = false; };
  }, []);

  useEffect(() => {
    const state = nameSaveRef.current;
    if (group.name === state.committed) state.stale.clear();
  }, [group.name, group.updatedAt, group.revision]);

  useEffect(() => {
    const state = nameSaveRef.current;
    if (state.stale.delete(group.name) && group.name !== state.committed) return;
    state.committed = group.name;
    if (!nameFocusedRef.current && !state.saving && state.pending === null) updateName(group.name);
  }, [group.name]);

  const memberIds = group.members.map((member) => member.botId);
  const addable = bots
    .filter(
      (bot) =>
        (bot.status ?? 'active') === 'active' &&
        bot.enabled !== false &&
        !memberIds.includes(bot.id) &&
        !isKeptLocal(cloud, bot.id),
    )
    .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  const canRemove = group.members.length > BOT_GROUP_MIN_MEMBERS;
  const canAdd = group.members.length < BOT_GROUP_MAX_MEMBERS;

  const mutate = async (
    run: (api: NonNullable<ReturnType<typeof botGroupApi>>) => Promise<BotGroupMutationResult>,
    fallbackKey: string,
  ): Promise<string | null> => {
    const api = botGroupApi();
    if (!api) return t(fallbackKey);
    const owner = getDataOwnerGeneration();
    try {
      const result = await run(api);
      if (!isDataOwnerGenerationCurrent(owner)) return null;
      if (!result.ok) return t(botGroupErrorKey(result.errorCode, fallbackKey));
      refreshBotGroups();
      return null;
    } catch {
      return t(fallbackKey);
    }
  };

  const saveName = async () => {
    const state = nameSaveRef.current;
    const trimmed = state.value.trim();
    if (!trimmed) {
      state.pending = null;
      if (!state.saving) { updateName(state.committed); setNameError(null); }
      return;
    }
    if (state.saving) { state.pending = trimmed === state.inFlight ? null : trimmed; return; }
    if (trimmed === state.committed) return;
    const groupId = group.id;
    const owner = getDataOwnerGeneration();
    state.saving = true;
    try {
      for (let next: string | null = trimmed; next !== null;) {
        const target = next;
        state.inFlight = target;
        setNameError(null);
        const failure = await mutate(
          (api) => api.updateBotGroup({ groupId, name: target }),
          'bots.groupChat.settings.nameSaveFailed',
        );
        if (!state.mounted || state.groupId !== groupId || !isDataOwnerGenerationCurrent(owner)) return;
        if (!failure) state.committed = target;
        const queued = state.pending;
        state.pending = null;
        if (queued !== null && queued !== state.committed) {
          if (!failure) state.stale.add(target);
          state.stale.delete(queued);
          next = queued;
          continue;
        }
        const settledFailure = queued === state.committed ? null : failure;
        setNameError(settledFailure);
        const current = state.value.trim();
        if ((settledFailure || !current) && !nameFocusedRef.current && (!current || current === target)) updateName(state.committed);
        next = null;
      }
    } finally { state.saving = false; state.inFlight = null; state.pending = null; }
  };

  const setMembers = async (botIds: string[]) => {
    if (busy) return;
    setBusy('members');
    setMembersError(null);
    const failure = await mutate(
      (api) => api.setBotGroupMembers({ groupId: group.id, botIds }),
      'bots.groupChat.settings.membersSaveFailed',
    );
    setBusy(null);
    setMembersError(failure);
    if (!failure) setPicking(false);
  };

  const setProjectDir = async (projectDir: string | null) => {
    setBusy('projectDir');
    setProjectDirError(null);
    const failure = await mutate(
      (api) => api.updateBotGroup({ groupId: group.id, projectDir }),
      'bots.groupChat.settings.projectDirSaveFailed',
    );
    setBusy(null);
    setProjectDirError(failure);
  };

  const askTrust = useAskRepositoryTrust();
  const chooseProjectDir = async () => {
    if (busy) return;
    const owner = getDataOwnerGeneration();
    const dialog = window.electronAPI?.dialog;
    if (typeof dialog?.showOpenDirectory !== 'function') {
      setProjectDirError(t('bots.groupChat.settings.projectDirSaveFailed'));
      return;
    }
    setBusy('projectDir');
    setProjectDirError(null);
    let picked: string | null = null;
    try {
      const result = await dialog.showOpenDirectory(group.projectDir ? { defaultPath: group.projectDir } : undefined);
      picked = result.success ? result.path : null;
    } catch {
      setBusy(null);
      setProjectDirError(t('bots.groupChat.settings.projectDirSaveFailed'));
      return;
    }
    const current = picked !== null && await askTrust(picked) && isDataOwnerGenerationCurrent(owner);
    if (!picked || !current || picked === group.projectDir) {
      setBusy(null);
      return;
    }
    await setProjectDir(picked);
  };

  const setReplyMode = async (replyMode: BotGroupReplyMode) => {
    if (busy || replyMode === group.replyMode) return;
    setBusy('replyMode');
    setReplyModeError(null);
    const failure = await mutate(
      (api) => api.updateBotGroup({ groupId: group.id, replyMode }),
      'bots.groupChat.settings.replyModeSaveFailed',
    );
    setBusy(null);
    setReplyModeError(failure);
  };

  const setSpeakingMode = async (speakingMode: BotGroupSpeakingMode) => {
    if (busy || speakingMode === group.speakingMode) return;
    setBusy('speakingMode');
    setSpeakingModeError(null);
    const failure = await mutate(
      (api) => api.updateBotGroup({ groupId: group.id, speakingMode }),
      'bots.groupChat.settings.speakingModeSaveFailed',
    );
    setBusy(null);
    setSpeakingModeError(failure);
  };

  const deleteGroup = async () => {
    if (busy) return;
    const confirmed = await confirm({
      title: t('bots.groupChat.settings.deleteConfirmTitle', { name: group.name }),
      description: t('bots.groupChat.settings.deleteNote'),
      confirmText: t('bots.groupChat.settings.delete'),
      cancelText: t('bots.cancel'),
      confirmVariant: 'destructive',
    });
    if (!confirmed) return;
    setBusy('delete');
    setDeleteError(null);
    const failure = await mutate(
      (api) => api.deleteBotGroup(group.id),
      'bots.groupChat.settings.deleteFailed',
    );
    setBusy(null);
    if (failure) {
      setDeleteError(failure);
      return;
    }
    navigate('/bots', { replace: true });
  };

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
      <div className="flex flex-col gap-6">
        <div className="flex flex-col items-center gap-2 text-center">
          <BotGroupAvatarStack members={group.members} size="md" max={4} />
          <p className="max-w-full truncate text-15 font-medium text-[var(--text-primary)]">{group.name}</p>
          <p className="-mt-1 text-12 text-[var(--text-tertiary)]">
            {t('bots.groupChat.memberCount', { count: group.members.length })}
          </p>
        </div>

        <FormField label={t('bots.groupChat.nameLabel')} error={nameError ?? undefined}>
          {(control) => (
            <Input
              {...control}
              size="md"
              value={name}
              maxLength={BOT_GROUP_NAME_MAX_CHARS}
              onChange={(value) => {
                updateName(value);
                setNameError(null);
              }}
              onFocus={() => {
                nameFocusedRef.current = true;
              }}
              onBlur={() => {
                nameFocusedRef.current = false;
                void saveName();
              }}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.nativeEvent.isComposing || event.keyCode === 229) return;
                event.preventDefault();
                void saveName();
              }}
            />
          )}
        </FormField>

        <section className="flex flex-col gap-2" aria-labelledby="bot-group-settings-members">
          <h3 id="bot-group-settings-members" className="text-13 font-medium text-[var(--settings-section-title)]">
            {t('bots.groupChat.settings.members')}
          </h3>
          <div className="overflow-hidden rounded-xl border border-[var(--border-default)]">
            {group.members.map((member) => {
              const mentionable = Boolean(onMentionMember) && !group.archived && !group.dissolvedAt && isActiveBotGroupMember(member);
              const mentionLabel = t('bots.groupChat.mention.memberAction', { name: member.name });
              return (
              <div
                key={member.botId}
                onContextMenu={mentionable ? (event) => {
                  event.preventDefault();
                  setMemberMenu({ member, x: event.clientX, y: event.clientY });
                } : undefined}
                className="flex min-h-11 items-center gap-2.5 border-b border-[var(--border-default)] px-3 py-2 text-13 text-[var(--text-primary)]"
              >
                {mentionable ? (
                  <button
                    type="button"
                    aria-label={mentionLabel}
                    disabled={busy !== null}
                    onClick={() => onMentionMember!(member)}
                    className="inline-flex shrink-0 cursor-pointer rounded-full outline-none transition-opacity duration-[var(--motion-fast)] hover:opacity-85 focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-default"
                  >
                    <BotAvatar bot={member} size="sm" />
                  </button>
                ) : (
                  <BotAvatar bot={member} size="sm" className={isActiveBotGroupMember(member) ? undefined : 'opacity-60'} />
                )}
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {mentionable ? (
                    <button
                      type="button"
                      aria-label={mentionLabel}
                      disabled={busy !== null}
                      onClick={() => onMentionMember!(member)}
                      className="min-w-0 cursor-pointer truncate rounded-lg text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:cursor-default disabled:no-underline"
                    >
                      {member.name}
                    </button>
                  ) : (
                    <span className="min-w-0 truncate">{member.name}</span>
                  )}
                </span>
                {!isActiveBotGroupMember(member) ? (
                  <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
                    {t(
                      member.status === 'paused'
                        ? 'bots.groupChat.memberStatus.paused'
                        : 'bots.groupChat.memberStatus.unavailable',
                    )}
                  </span>
                ) : null}
                <Tip
                  text={canRemove ? null : t('bots.groupChat.settings.minMembers', { min: BOT_GROUP_MIN_MEMBERS })}
                >
                  <span className="inline-flex shrink-0">
                    <Button
                      type="button"
                      variant="secondary"
                      tone="quiet"
                      size="xs"
                      compact
                      disabled={!canRemove || busy !== null}
                      aria-label={t('bots.groupChat.settings.removeNamed', { name: member.name })}
                      onClick={() => void setMembers(memberIds.filter((id) => id !== member.botId))}
                    >
                      {t('bots.groupChat.settings.remove')}
                    </Button>
                  </span>
                </Tip>
              </div>
              );
            })}
            <DropdownMenu open={Boolean(memberMenu)} onOpenChange={(next) => { if (!next) setMemberMenu(null); }}>
              <DropdownMenuTrigger asChild>
                <span
                  aria-hidden="true"
                  className="pointer-events-none fixed h-0 w-0"
                  style={{ left: memberMenu?.x ?? 0, top: memberMenu?.y ?? 0 }}
                />
              </DropdownMenuTrigger>
              {memberMenu ? (
                <DropdownMenuContent align="start" className="min-w-44">
                  <DropdownMenuItem
                    aria-label={t('bots.groupChat.mention.memberAction', { name: memberMenu.member.name })}
                    onSelect={() => {
                      const target = memberMenu.member;
                      setMemberMenu(null);
                      onMentionMember?.(target);
                    }}
                  >
                    <AtSign size={14} aria-hidden className="mr-2 shrink-0" />
                    <span className="min-w-0 truncate">{memberMenu.member.name}</span>
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => {
                    const targetName = memberMenu.member.name;
                    setMemberMenu(null);
                    if (targetName && navigator.clipboard?.writeText) {
                      void navigator.clipboard.writeText(targetName).then(
                        () => toast.success(t('chat.messageActionBar.copied')),
                        () => undefined,
                      );
                    }
                  }}>
                    <Copy size={14} aria-hidden className="mr-2 shrink-0" />
                    <span className="min-w-0 truncate">{t('bots.groupChat.mention.copyName')}</span>
                  </DropdownMenuItem>
                </DropdownMenuContent>
              ) : null}
            </DropdownMenu>
            <button
              type="button"
              aria-expanded={picking}
              disabled={!canAdd || busy !== null}
              onClick={() => setPicking((value) => !value)}
              className="flex min-h-11 w-full items-center gap-2.5 px-3 py-2 text-left text-13 text-[var(--text-secondary)] outline-none transition-colors enabled:hover:bg-[var(--surface-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:cursor-not-allowed disabled:opacity-60"
            >
              <span
                aria-hidden
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border border-dashed border-[var(--text-tertiary)]"
              >
                <Plus size={13} />
              </span>
              <span className="min-w-0 flex-1 truncate">{t('bots.add')}</span>
              {!canAdd ? (
                <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
                  {t('bots.groupChat.settings.maxMembers', { max: BOT_GROUP_MAX_MEMBERS })}
                </span>
              ) : null}
            </button>
            {picking && canAdd ? (
              <div className="flex flex-col gap-0.5 border-t border-[var(--border-default)] p-1">
                {addable.length === 0 ? (
                  <p className="px-2.5 py-2 text-12 text-[var(--text-tertiary)]">
                    {t('bots.groupChat.settings.noMoreBots')}
                  </p>
                ) : (
                  addable.map((bot) => (
                    <button
                      key={bot.id}
                      type="button"
                      disabled={busy !== null}
                      onClick={() => void setMembers([...memberIds, bot.id])}
                      className="flex min-h-10 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-13 text-[var(--text-primary)] outline-none transition-colors enabled:hover:bg-[var(--model-item-hover)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)] disabled:opacity-60"
                    >
                      <BotAvatar bot={bot} size="sm" />
                      <span className="min-w-0 flex-1 truncate">{bot.name}</span>
                      <Plus size={14} aria-hidden className="shrink-0 text-[var(--text-tertiary)]" />
                    </button>
                  ))
                )}
              </div>
            ) : null}
          </div>
          {membersError ? (
            <p role="alert" className="text-12 text-[var(--error-fg)]">
              {membersError}
            </p>
          ) : null}
        </section>

        <section className="flex flex-col gap-2" aria-labelledby="bot-group-settings-project">
          <h3 id="bot-group-settings-project" className="text-13 font-medium text-[var(--settings-section-title)]">
            {t('bots.groupChat.settings.projectDir')}
          </h3>
          <div className="overflow-hidden rounded-xl border border-[var(--border-default)]">
            <div
              data-testid="bot-group-project-dir"
              className="flex min-h-11 items-center gap-2.5 px-3 py-2 text-13 text-[var(--text-primary)]"
            >
              <Folder size={16} aria-hidden className="shrink-0 text-[var(--text-secondary)]" />
              {group.projectDir ? (
                <Tip text={group.projectDir}>
                  <span className="min-w-0 flex-1 truncate">
                    {botGroupPathBasename(group.projectDir)}
                  </span>
                </Tip>
              ) : (
                <span className="min-w-0 flex-1 truncate text-[var(--text-tertiary)]">
                  {t('bots.groupChat.settings.projectDirNone')}
                </span>
              )}
              {group.projectDir ? (
                <Button
                  type="button"
                  variant="secondary"
                  tone="quiet"
                  size="xs"
                  compact
                  disabled={busy !== null}
                  onClick={() => void setProjectDir(null)}
                >
                  {t('bots.groupChat.settings.projectDirClear')}
                </Button>
              ) : null}
              <Button
                type="button"
                variant="secondary"
                tone="quiet"
                size="xs"
                compact
                disabled={busy !== null}
                loading={busy === 'projectDir'}
                onClick={() => void chooseProjectDir()}
              >
                {t(
                  group.projectDir
                    ? 'bots.groupChat.settings.projectDirChange'
                    : 'bots.groupChat.settings.projectDirChoose',
                )}
              </Button>
            </div>
          </div>
          <p className="text-12 leading-normal text-[var(--text-tertiary)]">
            {t('bots.groupChat.settings.projectDirNote')}
          </p>
          {projectDirError ? (
            <p role="alert" className="text-12 text-[var(--error-fg)]">
              {projectDirError}
            </p>
          ) : null}
        </section>

        <section className="flex flex-col gap-2" aria-labelledby="bot-group-settings-reply">
          <h3 id="bot-group-settings-reply" className="text-13 font-medium text-[var(--settings-section-title)]">
            {t('bots.groupChat.settings.replyMode')}
          </h3>
          <SegmentedControl<BotGroupReplyMode>
            aria-label={t('bots.groupChat.settings.replyMode')}
            value={group.replyMode}
            fullWidth
            disabled={busy !== null}
            options={[
              { value: 'all', label: t('bots.groupChat.settings.replyModeAll') },
              { value: 'mentioned', label: t('bots.groupChat.settings.replyModeMentioned') },
            ]}
            onValueChange={(value) => void setReplyMode(value)}
          />
          <p className="text-12 leading-normal text-[var(--text-tertiary)]">
            {t('bots.groupChat.settings.replyModeNote')}
          </p>
          {replyModeError ? (
            <p role="alert" className="text-12 text-[var(--error-fg)]">
              {replyModeError}
            </p>
          ) : null}
        </section>

        <section className="flex flex-col gap-2" aria-labelledby="bot-group-settings-speaking">
          <h3 id="bot-group-settings-speaking" className="text-13 font-medium text-[var(--settings-section-title)]">
            {t('bots.groupChat.settings.speakingMode')}
          </h3>
          <SegmentedControl<BotGroupSpeakingMode>
            aria-label={t('bots.groupChat.settings.speakingMode')}
            value={group.speakingMode}
            fullWidth
            disabled={busy !== null}
            options={[
              { value: 'auto', label: t('bots.groupChat.settings.speakingModeAuto') },
              { value: 'sequential', label: t('bots.groupChat.settings.speakingModeSequential') },
            ]}
            onValueChange={(value) => void setSpeakingMode(value)}
          />
          <p className="text-12 leading-normal text-[var(--text-tertiary)]">
            {t(group.speakingMode === 'sequential'
              ? 'bots.groupChat.settings.speakingModeSequentialNote'
              : 'bots.groupChat.settings.speakingModeAutoNote')}
          </p>
          {speakingModeError ? (
            <p role="alert" className="text-12 text-[var(--error-fg)]">
              {speakingModeError}
            </p>
          ) : null}
        </section>

        <section className="flex flex-col gap-2">
          <Button
            variant="secondary"
            tone="danger"
            size="md"
            compact
            disabled={busy !== null}
            loading={busy === 'delete'}
            onClick={() => void deleteGroup()}
            className="self-start"
          >
            {t('bots.groupChat.settings.delete')}
          </Button>
          <p className="text-12 leading-normal text-[var(--text-tertiary)]">
            {t('bots.groupChat.settings.deleteNote')}
          </p>
          {deleteError ? (
            <p role="alert" className="text-12 text-[var(--error-fg)]">
              {deleteError}
            </p>
          ) : null}
        </section>
      </div>
    </div>
  );
}
