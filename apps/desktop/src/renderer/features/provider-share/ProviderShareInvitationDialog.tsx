import { Check, Eye, Folder, Monitor, ShieldCheck } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import type { ProviderShareInvitation } from '@cindy/device-link';

import { Button } from '@/components/ui/button';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { mapIpcErrorToI18nKey } from '@/utils/ipcError';
import {
  ProviderShareDialog,
  ProviderShareDialogFooter,
  ProviderShareDialogTitle,
} from './ProviderShareDialog';
import { refreshProviderShareReceived } from './providerShareStore';
import { ShareAvatar } from './ShareAvatar';

const SEEN_INVITATIONS_PREFIX = 'cindy:provider-share-seen-invitations:';
const MAX_SEEN_INVITATIONS = 200;

function seenStorageKey(ownerId: string): string {
  return `${SEEN_INVITATIONS_PREFIX}${ownerId}`;
}

export function providerShareInvitationSeenKey(
  invitation: Pick<ProviderShareInvitation, 'memberId' | 'invitedAt'>,
): string {
  const invitedAt = typeof invitation.invitedAt === 'string' ? invitation.invitedAt.trim() : '';
  return invitedAt ? `${invitation.memberId}:${invitedAt}` : invitation.memberId;
}

export function readSeenProviderShareInvitations(ownerId: string | null): Set<string> {
  if (!ownerId || typeof window === 'undefined') return new Set();
  try {
    const raw = window.localStorage.getItem(seenStorageKey(ownerId));
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.filter((item): item is string => typeof item === 'string' && item.length > 0));
  } catch {
    return new Set();
  }
}

export function markSeenProviderShareInvitations(ownerId: string | null, memberIds: readonly string[]): void {
  if (!ownerId || memberIds.length === 0 || typeof window === 'undefined') return;
  try {
    const existing = [...readSeenProviderShareInvitations(ownerId)];
    const merged = [...existing];
    for (const id of memberIds) {
      if (id && !merged.includes(id)) merged.push(id);
    }
    const trimmed = merged.length > MAX_SEEN_INVITATIONS
      ? merged.slice(merged.length - MAX_SEEN_INVITATIONS)
      : merged;
    window.localStorage.setItem(seenStorageKey(ownerId), JSON.stringify(trimmed));
  } catch {
  }
}

type InvitationDialogView =
  | { kind: 'ask' }
  | { kind: 'done'; ownerPaused: boolean };

export type ProviderShareInvitationDialogPhase = 'idle' | 'submitting' | 'done';

export function ProviderShareInvitationDialog({
  invitation,
  onClose,
  onNewTask,
  onPhaseChange,
}: {
  invitation: ProviderShareInvitation;
  onClose: () => void;
  onNewTask: () => void;
  onPhaseChange?: (phase: ProviderShareInvitationDialogPhase) => void;
}) {
  const { t } = useTranslation();
  const [view, setView] = useState<InvitationDialogView>({ kind: 'ask' });
  const [busy, setBusy] = useState<'accept' | 'decline' | null>(null);
  const mounted = useRef(true);
  const onPhaseChangeRef = useRef(onPhaseChange);
  onPhaseChangeRef.current = onPhaseChange;

  useEffect(() => {
    mounted.current = true;
    onPhaseChangeRef.current?.('idle');
    return () => {
      mounted.current = false;
    };
  }, []);

  const owner = invitation.owner.displayName;
  const provider = invitation.providerLabel;

  const accept = useCallback(async () => {
    if (busy) return;
    const ownerAtStart = getDataOwnerGeneration();
    setBusy('accept');
    onPhaseChangeRef.current?.('submitting');
    try {
      const result = await window.electronAPI.providerShare.command({
        action: 'accept-invitation',
        memberId: invitation.memberId,
      });
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      refreshProviderShareReceived();
      if (!mounted.current) return;
      onPhaseChangeRef.current?.('done');
      setView({ kind: 'done', ownerPaused: result.status === 'paused' || result.ownerPaused === true });
    } catch (error) {
      if (!mounted.current || !isDataOwnerGenerationCurrent(ownerAtStart)) return;
      onPhaseChangeRef.current?.('idle');
      toast.error(t(mapIpcErrorToI18nKey(error)));
    } finally {
      if (mounted.current && isDataOwnerGenerationCurrent(ownerAtStart)) setBusy(null);
    }
  }, [busy, invitation.memberId, t]);

  const decline = useCallback(async () => {
    if (busy) return;
    const ownerAtStart = getDataOwnerGeneration();
    setBusy('decline');
    onPhaseChangeRef.current?.('submitting');
    try {
      await window.electronAPI.providerShare.command({
        action: 'leave',
        memberId: invitation.memberId,
      });
      if (!isDataOwnerGenerationCurrent(ownerAtStart)) return;
      refreshProviderShareReceived();
      if (!mounted.current) return;
      toast.info(t('providerShare.invitation.declinedToast', { name: owner, provider }));
      onClose();
    } catch (error) {
      if (!mounted.current || !isDataOwnerGenerationCurrent(ownerAtStart)) return;
      onPhaseChangeRef.current?.('idle');
      toast.error(t(mapIpcErrorToI18nKey(error)));
    } finally {
      if (mounted.current && isDataOwnerGenerationCurrent(ownerAtStart)) setBusy(null);
    }
  }, [busy, invitation.memberId, onClose, owner, provider, t]);

  let body: ReactNode;
  if (view.kind === 'done') {
    const label = t('newChat.modelSelector.unified.railRemoteProvider', {
      provider,
      device: t('providerShare.received.fromOwner', { name: owner }),
    });
    body = view.ownerPaused ? (
      <>
        <InvitationStateCenter
          icon={<Check size={18} aria-hidden />}
          title={t('providerShare.invitation.donePausedTitle', { name: owner, provider })}
          description={t('providerShare.invitation.donePausedDescription')}
        />
        <ProviderShareDialogFooter>
          <Button variant="cta" palette="confirmation" size="lg" onClick={onClose}>
            {t('providerShare.apply.close')}
          </Button>
        </ProviderShareDialogFooter>
      </>
    ) : (
      <>
        <InvitationStateCenter
          icon={<Check size={18} aria-hidden />}
          title={t('providerShare.apply.doneTitle', { name: owner, provider })}
          description={t('providerShare.apply.doneDescription', { label })}
        />
        <ProviderShareDialogFooter>
          <Button variant="secondary" palette="confirmation" size="lg" onClick={onClose}>
            {t('providerShare.apply.later')}
          </Button>
          <Button variant="cta" palette="confirmation" size="lg" onClick={() => { onClose(); onNewTask(); }}>
            {t('providerShare.apply.newTask')}
          </Button>
        </ProviderShareDialogFooter>
      </>
    );
  } else {
    body = (
      <>
        <ProviderShareDialogTitle>
          {t('providerShare.invitation.title', { name: owner, provider })}
        </ProviderShareDialogTitle>
        <div className="mt-3.5 flex items-center gap-3 rounded-xl border border-[var(--border-default)] p-3">
          <ShareAvatar displayName={owner} avatarUrl={invitation.owner.avatarUrl} size="lg" />
          <div className="flex min-w-0 flex-col gap-0.5">
            <span className="truncate text-14 font-medium text-[var(--text-primary)]">{owner}</span>
            <span className="truncate text-12 text-[var(--text-secondary)]">{provider}</span>
          </div>
        </div>
        <ul className="mt-3.5 flex flex-col gap-2.5">
          <InvitationFact
            icon={<Monitor size={16} aria-hidden />}
            title={t('providerShare.apply.factRuns', { name: owner, provider })}
            detail={t('providerShare.apply.factRunsDetail', { name: owner, provider })}
          />
          <InvitationFact
            icon={<Folder size={16} aria-hidden />}
            title={t('providerShare.apply.factFiles')}
            detail={t('providerShare.apply.factFilesDetail')}
          />
          <InvitationFact
            icon={<Eye size={16} aria-hidden />}
            title={t('providerShare.apply.factPrivacy', { name: owner })}
            detail={t('providerShare.apply.factPrivacyDetail', { name: owner })}
          />
          <InvitationFact
            icon={<ShieldCheck size={16} aria-hidden />}
            title={t('providerShare.invitation.factAutoRoute')}
            detail={t('providerShare.invitation.factAutoRouteDetail')}
          />
        </ul>
        {invitation.ownerPaused && (
          <p className="mt-3 rounded-lg bg-[var(--surface-chip)] px-3 py-2 text-12 leading-[1.5] text-[var(--text-secondary)]">
            {t('providerShare.invitation.ownerPausedHint')}
          </p>
        )}
        <ProviderShareDialogFooter>
          <Button
            variant="secondary"
            tone="danger"
            size="lg"
            data-testid="provider-share-invitation-decline"
            loading={busy === 'decline'}
            disabled={busy !== null}
            onClick={() => void decline()}
          >
            {t('providerShare.invitation.decline')}
          </Button>
          <Button
            variant="secondary"
            palette="confirmation"
            size="lg"
            data-testid="provider-share-invitation-later"
            disabled={busy !== null}
            onClick={onClose}
          >
            {t('providerShare.invitation.later')}
          </Button>
          <Button
            variant="cta"
            palette="confirmation"
            size="lg"
            data-testid="provider-share-invitation-enable"
            loading={busy === 'accept'}
            disabled={busy !== null}
            onClick={() => void accept()}
          >
            {t('providerShare.invitation.enable')}
          </Button>
        </ProviderShareDialogFooter>
      </>
    );
  }

  return (
    <ProviderShareDialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      busy={busy !== null}
      testId="provider-share-invitation-dialog"
    >
      <div data-invitation-state={view.kind} className="contents">{body}</div>
    </ProviderShareDialog>
  );
}

function InvitationFact({ icon, title, detail }: { icon: ReactNode; title: string; detail: string }) {
  return (
    <li className="flex gap-2.5 text-13 leading-[1.45] text-[var(--text-primary)]">
      <span className="mt-0.5 shrink-0 text-[var(--text-secondary)]">{icon}</span>
      <span className="flex min-w-0 flex-col">
        {title}
        <span className="text-12 text-[var(--text-secondary)]">{detail}</span>
      </span>
    </li>
  );
}

function InvitationStateCenter({
  icon,
  title,
  description,
}: {
  icon: ReactNode;
  title: string;
  description?: string;
}) {
  return (
    <div className="flex flex-col items-center px-1 pt-2 text-center">
      <span
        aria-hidden="true"
        className="mb-3 mt-1.5 flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface-chip)] text-[var(--text-primary)]"
      >
        {icon}
      </span>
      <ProviderShareDialogTitle>{title}</ProviderShareDialogTitle>
      {description && <p className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">{description}</p>}
    </div>
  );
}
