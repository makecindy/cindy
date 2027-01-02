import { CirclePause, CirclePlay, Gauge, MoreHorizontal, Pencil, SlidersHorizontal, Trash2 } from 'lucide-react';
import { useRef } from 'react';
import { useTranslation } from 'react-i18next';

import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tip } from '@/components/ui/tooltip';
import { cn } from '@/lib/utils';

import type { ProviderShareMemberView, ProviderShareReshareView } from '../../../shared/providerShare';
import { providerShareMemberName } from '../../../shared/providerShareMemberNote';
import { ShareAvatar } from './ShareAvatar';

export interface ProviderShareMemberActions {
  busy: (id: string) => boolean;
  canApproveReshare: boolean;
  onTogglePause: (member: ProviderShareMemberView) => void;
  onRemove: (member: ProviderShareMemberView) => void;
  onEditNote: (member: ProviderShareMemberView, trigger: HTMLButtonElement | null) => void;
  onModelAccess?: (member: ProviderShareMemberView, trigger: HTMLButtonElement | null) => void;
  onTokenLimit?: (member: ProviderShareMemberView, trigger: HTMLButtonElement | null) => void;
  onReshare: (member: ProviderShareMemberView, reshare: ProviderShareReshareView, decision: 'approve' | 'reject') => void;
}

export function ShareMemberStatus({ member }: { member: ProviderShareMemberView }) {
  const { t } = useTranslation();
  const pendingAcceptance = member.pendingAcceptance === true;
  const ownerPaused = member.ownerPaused === true;
  if (pendingAcceptance) {
    return (
      <span className="inline-flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
        <span
          data-testid="provider-share-member-pending"
          className="inline-flex items-center rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-11 font-medium text-[var(--text-secondary)]"
        >
          {t('providerShare.manage.members.statusPendingAcceptance')}
        </span>
        {ownerPaused && (
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--remote-status-disconnected)]" />
            {t('providerShare.manage.members.statusPaused')}
          </span>
        )}
      </span>
    );
  }
  const paused = member.status === 'paused';
  const limitBlocked = !paused && member.tokenLimit?.blocked === true;
  return (
    <span className="inline-flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
      <span
        aria-hidden="true"
        className={cn(
          'h-1.5 w-1.5 shrink-0 rounded-full',
          paused || limitBlocked ? 'bg-[var(--remote-status-disconnected)]' : 'bg-[var(--remote-status-ready)]',
        )}
      />
      {paused
        ? t('providerShare.manage.members.statusPaused')
        : limitBlocked
          ? t('providerShare.memberTokenLimit.statusBlocked')
          : member.runningTasks > 0
            ? t('providerShare.manage.members.statusRunning', { count: member.runningTasks })
            : t('providerShare.manage.members.statusActive')}
    </span>
  );
}

export function ShareMemberMenu({
  member,
  disabled,
  onTogglePause,
  onRemove,
  onEditNote,
  onModelAccess,
  onTokenLimit,
}: {
  member: ProviderShareMemberView;
  disabled: boolean;
  onTogglePause: () => void;
  onRemove: () => void;
  onEditNote: (trigger: HTMLButtonElement | null) => void;
  onModelAccess?: (trigger: HTMLButtonElement | null) => void;
  onTokenLimit?: (trigger: HTMLButtonElement | null) => void;
}) {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const pendingAcceptance = member.pendingAcceptance === true;
  const ownerPaused = member.ownerPaused === true;
  const paused = member.status === 'paused';
  const showResume = pendingAcceptance ? ownerPaused : paused;
  const label = t('providerShare.manage.members.moreAria', { name: providerShareMemberName(member) });
  const PauseIcon = showResume ? CirclePlay : CirclePause;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Tip text={label}>
          <button
            ref={triggerRef}
            type="button"
            aria-label={label}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
          >
            <MoreHorizontal size={18} />
          </button>
        </Tip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {!pendingAcceptance && onModelAccess && <DropdownMenuItem disabled={disabled} onClick={() => onModelAccess(triggerRef.current)}>
          <SlidersHorizontal size={18} className="mr-2.5" />
          {t('providerShare.modelAccess.memberTitle')}
        </DropdownMenuItem>}
        {!pendingAcceptance && onTokenLimit && <DropdownMenuItem disabled={disabled} onClick={() => onTokenLimit(triggerRef.current)}>
          <Gauge size={18} className="mr-2.5" />
          {t('providerShare.memberTokenLimit.menuItem')}
        </DropdownMenuItem>}
        {!pendingAcceptance && <DropdownMenuItem disabled={disabled} onClick={() => onEditNote(triggerRef.current)}>
          <Pencil size={18} className="mr-2.5" />
          {t(member.note ? 'providerShare.manage.memberNote.edit' : 'providerShare.manage.memberNote.add')}
        </DropdownMenuItem>}
        <DropdownMenuItem disabled={disabled} onClick={onTogglePause}>
          <PauseIcon size={18} className="mr-2.5" />
          {t(showResume ? 'providerShare.manage.members.resume' : 'providerShare.manage.members.pause')}
        </DropdownMenuItem>
        <DropdownMenuItem variant="danger" disabled={disabled} onClick={onRemove}>
          <Trash2 size={18} className="mr-2.5" />
          {t('providerShare.manage.members.remove')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ShareOwnerMenu({ onOpen, disabled }: { onOpen: (trigger: HTMLButtonElement | null) => void; disabled?: boolean }) {
  const { t } = useTranslation();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const label = t('providerShare.manage.members.moreAria', { name: t('providerShare.insights.you') });
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Tip text={label}>
          <button ref={triggerRef} type="button" aria-label={label} disabled={disabled}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full text-[var(--text-tertiary)] transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:opacity-50">
            <MoreHorizontal size={18} />
          </button>
        </Tip>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem disabled={disabled} onClick={() => onOpen(triggerRef.current)}>
          <Gauge size={18} className="mr-2.5" />
          {t('providerShare.memberTokenLimit.menuItem')}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ShareMemberReshares({
  member,
  actions,
  className,
}: {
  member: ProviderShareMemberView;
  actions: ProviderShareMemberActions;
  className?: string;
}) {
  const { t } = useTranslation();
  const decided = (member.reshares ?? []).filter((reshare) => reshare.state !== 'pending');
  if (decided.length === 0) return null;
  return (
    <div className={cn('flex flex-col gap-1.5', className)} data-testid="provider-share-reshare-list">
      <span className="text-12 text-[var(--text-tertiary)]">
        {t('providerShare.manage.reshare.listTitle', { owner: providerShareMemberName(member) })}
      </span>
      {decided.map((reshare) => {
        const approved = reshare.state === 'approved';
        return (
          <div key={reshare.id} data-testid="provider-share-reshare-item" className="flex flex-wrap items-center gap-2">
            <ShareAvatar
              displayName={reshare.name}
              avatarUrl={reshare.avatarUrl}
              size="sm"
              className={cn(!approved && 'opacity-70')}
            />
            <span className={cn('min-w-0 flex-1 truncate text-13 text-[var(--text-primary)]', !approved && 'opacity-70')}>
              {reshare.name}
              <span className="ml-2 text-12 text-[var(--text-secondary)]">
                {t(approved ? 'providerShare.manage.reshare.stateApproved' : 'providerShare.manage.reshare.stateRejected')}
              </span>
            </span>
            <Button
              variant="secondary"
              size="sm"
              compact
              tone={approved ? 'danger' : undefined}
              disabled={actions.busy(reshare.id) || (!approved && !actions.canApproveReshare)}
              aria-label={t(
                approved ? 'providerShare.manage.reshare.revokeAria' : 'providerShare.manage.reshare.approveAria',
                { name: reshare.name },
              )}
              onClick={() => actions.onReshare(member, reshare, approved ? 'reject' : 'approve')}
            >
              {t(approved ? 'providerShare.manage.reshare.revoke' : 'providerShare.manage.reshare.approve')}
            </Button>
          </div>
        );
      })}
    </div>
  );
}
