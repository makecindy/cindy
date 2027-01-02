import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import { useAuth } from '@/contexts/AuthContext';

import { makeGenericNewMakerRouteState } from '@/features/cc-agent/lib/genericNewMakerRouteState';
import { toast } from '@/lib/toast';
import { useProviderShareFavoriteCleanupFailed } from '@/state/providerShareFavorites';

import type { ProviderShareInvitation } from '@cindy/device-link';
import type { ProviderShareSettledEvent } from '../../../shared/providerShare';
import {
  ProviderShareApplyDialog,
  isProviderShareRequestTrackedByDialog,
  providerShareDialogSendsInFlight,
} from './ProviderShareApplyDialog';
import { ProviderShareApproveDialog } from './ProviderShareApproveDialog';
import {
  ProviderShareInvitationDialog,
  markSeenProviderShareInvitations,
  providerShareInvitationSeenKey,
  readSeenProviderShareInvitations,
  type ProviderShareInvitationDialogPhase,
} from './ProviderShareInvitationDialog';
import { pendingRequestsFromOwnerState } from './providerShareFormat';
import { providerShareManagePath, providersSettingsPath } from './providerShareNavigation';
import {
  addProviderShareRequested,
  refreshProviderShareFavoriteMembership,
  getProviderSharePendingRequests,
  getProviderSharePendingReshares,
  refreshProviderShareOwnerPending,
  useProviderShareApprovalSelection,
  useProviderShareInvitations,
  useProviderShareInvitationsActive,
  useProviderSharePendingRequests,
  useProviderShareReceived,
} from './providerShareStore';
import { subscribeProviderShareJoin } from './joinIntent';
import { useLegalTermsGateBlocking } from '@/components/auth/legalTermsGateState';

const SETTLED_TOAST_MS = 6000;
const MERGED_INVITATION_TOAST_ID = 'provider-share-invitations';

export function ProviderShareGlobalHost({ manualOnly = false }: { manualOnly?: boolean }) {
  const legalTermsGateBlocking = useLegalTermsGateBlocking();
  const { t } = useTranslation();
  const { dataOwnerId, dataOwnerGeneration } = useAuth();
  useEffect(() => {
    if (manualOnly) return;
    refreshProviderShareFavoriteMembership();
  }, [dataOwnerId, dataOwnerGeneration, manualOnly]);
  const favoriteCleanupFailed = useProviderShareFavoriteCleanupFailed();
  useEffect(() => {
    if (!manualOnly && favoriteCleanupFailed) toast.error(t('newChat.modelSelector.unified.favoritesCleanupFailed'));
  }, [favoriteCleanupFailed, manualOnly, t]);
  const navigate = useNavigate();
  const location = useLocation();
  const navigateRef = useRef(navigate);
  navigateRef.current = navigate;
  const pathnameRef = useRef(location.pathname);
  pathnameRef.current = location.pathname;
  const tRef = useRef(t);
  tRef.current = t;

  const pending = useProviderSharePendingRequests();
  const { received } = useProviderShareReceived();
  const invitations = useProviderShareInvitations();
  const invitationsActive = useProviderShareInvitationsActive();
  const selection = useProviderShareApprovalSelection();
  const queuedRef = useRef(new Set<string>());
  const [queue, setQueue] = useState<readonly string[]>([]);
  const [join, setJoin] = useState<{ link: string; id: number } | null>(null);
  const joinSeq = useRef(0);
  const [activeInvitation, setActiveInvitation] = useState<ProviderShareInvitation | null>(null);
  const invitationPhaseRef = useRef<ProviderShareInvitationDialogPhase>('idle');
  const justClosedModalRef = useRef(false);
  const mergedToastIdRef = useRef<string | null>(null);
  const seenInvitationsRef = useRef<{ ownerId: string | null; ids: Set<string> }>({
    ownerId: null,
    ids: new Set(),
  });

  const dismissMergedToast = useCallback(() => {
    const id = mergedToastIdRef.current;
    mergedToastIdRef.current = null;
    if (id) toast.dismiss(id);
  }, []);

  const closeActiveInvitation = useCallback(() => {
    justClosedModalRef.current = true;
    invitationPhaseRef.current = 'idle';
    setActiveInvitation(null);
  }, []);

  useEffect(() => dismissMergedToast, [dismissMergedToast]);

  useEffect(() => {
    justClosedModalRef.current = false;
    invitationPhaseRef.current = 'idle';
    setActiveInvitation(null);
    dismissMergedToast();
    seenInvitationsRef.current = {
      ownerId: dataOwnerId,
      ids: readSeenProviderShareInvitations(dataOwnerId),
    };
  }, [dataOwnerId, dataOwnerGeneration, dismissMergedToast]);

  useEffect(() => {
    if (!invitationsActive || invitations.length === 0) dismissMergedToast();
  }, [dismissMergedToast, invitations.length, invitationsActive]);

  useEffect(() => {
    if (!activeInvitation || invitationPhaseRef.current !== 'idle') return;
    if (!invitationsActive) {
      closeActiveInvitation();
      return;
    }
    const acceptedElsewhere = received.some(
      (share) => share.memberId === activeInvitation.memberId || share.shareId === activeInvitation.shareId,
    );
    if (acceptedElsewhere) {
      closeActiveInvitation();
      return;
    }
    const stillPresent = invitations.some(
      (inv) => inv.memberId === activeInvitation.memberId && inv.invitedAt === activeInvitation.invitedAt,
    );
    if (stillPresent) return;
    closeActiveInvitation();
    toast.info(tRef.current('providerShare.invitation.revokedToast'), { duration: SETTLED_TOAST_MS });
  }, [activeInvitation, closeActiveInvitation, invitations, invitationsActive, received]);

  useEffect(() => {
    if (manualOnly || legalTermsGateBlocking || !dataOwnerId || !invitationsActive) return;
    if (activeInvitation !== null) return;
    const wasClosingModal = justClosedModalRef.current;
    justClosedModalRef.current = false;
    if (invitations.length === 0) return;
    if (seenInvitationsRef.current.ownerId !== dataOwnerId) {
      seenInvitationsRef.current = {
        ownerId: dataOwnerId,
        ids: readSeenProviderShareInvitations(dataOwnerId),
      };
    }
    const persisted = readSeenProviderShareInvitations(dataOwnerId);
    for (const id of persisted) seenInvitationsRef.current.ids.add(id);
    const unseen = invitations.filter((inv) => !seenInvitationsRef.current.ids.has(providerShareInvitationSeenKey(inv)));
    if (unseen.length === 0) return;
    const keys = unseen.map((inv) => providerShareInvitationSeenKey(inv));
    for (const key of keys) seenInvitationsRef.current.ids.add(key);
    markSeenProviderShareInvitations(dataOwnerId, keys);
    if (unseen.length === 1 && !wasClosingModal && mergedToastIdRef.current === null) {
      invitationPhaseRef.current = 'idle';
      setActiveInvitation(unseen[0]);
      return;
    }
    const id = toast.info(tRef.current('providerShare.invitation.toastMultiple', { count: invitations.length }), {
      id: MERGED_INVITATION_TOAST_ID,
      duration: 0,
      dismissLabel: tRef.current('common.dismiss'),
      action: {
        label: tRef.current('providerShare.invitation.toastAction'),
        onClick: () => {
          mergedToastIdRef.current = null;
          navigateRef.current(providersSettingsPath());
        },
      },
      onClose: () => {
        if (mergedToastIdRef.current === MERGED_INVITATION_TOAST_ID) {
          mergedToastIdRef.current = null;
        }
      },
    });
    mergedToastIdRef.current = id || MERGED_INVITATION_TOAST_ID;
  }, [activeInvitation, dataOwnerId, invitations, invitationsActive, legalTermsGateBlocking, manualOnly]);

  const enqueue = useCallback((requestIds: readonly string[]) => {
    const fresh = requestIds.filter((id) => !queuedRef.current.has(id));
    if (fresh.length === 0) return;
    for (const id of fresh) queuedRef.current.add(id);
    setQueue((current) => [...current, ...fresh]);
  }, []);

  const openJoin = useCallback((link: string) => {
    const trimmed = link.trim();
    if (!trimmed) return;
    setJoin((current) => (current?.link === trimmed ? current : { link: trimmed, id: ++joinSeq.current }));
  }, []);

  useEffect(() => {
    if (manualOnly) return;
    const api = (window as Partial<Window>).electronAPI?.providerShare;
    if (!api) return;
    let disposed = false;

    void refreshProviderShareOwnerPending().then((state) => {
      if (disposed || !state?.ready) return;
      enqueue(pendingRequestsFromOwnerState(state).filter((item) => !item.quiet).map((item) => item.request.requestId));
    });

    const offRequested = api.onRequested((event) => {
      addProviderShareRequested(event);
      if (!event.quiet) enqueue([event.request.requestId]);
    });
    const offOwned = api.onOwnedChanged(() => {
      if (getProviderSharePendingRequests().length > 0 || getProviderSharePendingReshares().length > 0) {
        void refreshProviderShareOwnerPending();
      }
    });
    const offReshare = api.onReshareRequested?.(() => void refreshProviderShareOwnerPending()) ?? (() => undefined);
    const offManage = api.onOpenManage(({ providerId }) => {
      navigateRef.current(providerShareManagePath(providerId));
    });
    const offOpenJoin = api.onOpenJoin(({ link }) => openJoin(link));
    const announceSettled = (event: ProviderShareSettledEvent) => {
      const translate = tRef.current;
      const name = event.preview?.owner.displayName;
      const provider = event.preview?.providerLabel;
      switch (event.state.status) {
        case 'approved':
          toast.success(
            name && provider
              ? translate('providerShare.apply.toastApproved', { name, provider })
              : translate('providerShare.apply.toastApprovedGeneric'),
            { duration: SETTLED_TOAST_MS },
          );
          break;
        case 'rejected':
          toast.info(
            name
              ? translate('providerShare.apply.toastRejected', { name })
              : translate('providerShare.apply.toastRejectedGeneric'),
            { duration: SETTLED_TOAST_MS },
          );
          break;
        case 'expired':
          toast.info(translate('providerShare.apply.toastExpired'), { duration: SETTLED_TOAST_MS });
          break;
        default:
          break;
      }
    };
    const offSettled = api.onSettled((event: ProviderShareSettledEvent) => {
      const { requestId } = event.state;
      if (isProviderShareRequestTrackedByDialog(requestId)) return;
      const sends = providerShareDialogSendsInFlight();
      if (sends.length === 0) {
        announceSettled(event);
        return;
      }
      void Promise.all(sends).then((sent) => {
        if (!disposed && !sent.includes(requestId)) announceSettled(event);
      });
    });
    const offJoinIntent = subscribeProviderShareJoin(openJoin);

    return () => {
      disposed = true;
      offRequested();
      offOwned();
      offReshare();
      offManage();
      offOpenJoin();
      offSettled();
      offJoinIntent();
    };
  }, [enqueue, openJoin, manualOnly]);

  const selectedId = selection?.item.request.requestId;
  useEffect(() => {
    if (!selectedId) return;
    queuedRef.current.add(selectedId);
    setQueue((items) => items.filter((id) => id !== selectedId));
  }, [selectedId]);

  const currentId = queue[0] ?? null;
  const queued = currentId ? pending.find((item) => item.request.requestId === currentId) ?? null : null;
  const current = selection?.item ?? queued;

  useEffect(() => {
    if (currentId && !queued) setQueue((items) => items.filter((id) => id !== currentId));
  }, [queued, currentId]);

  const closeApproval = useCallback(() => {
    if (selection) {
      selection.onClose();
      return;
    }
    setQueue((items) => (items.length > 0 ? items.slice(1) : items));
  }, [selection]);

  const openNewTask = useCallback(() => {
    navigateRef.current('/cc-agent/new', { state: makeGenericNewMakerRouteState(pathnameRef.current) });
  }, []);

  if (legalTermsGateBlocking) return null;
  return (
    <>
      {current && <ProviderShareApproveDialog
        key={current.request.requestId}
        item={current}
        onClose={closeApproval}
        returnFocusTo={selection?.trigger}
      />}
      {join && (
        <ProviderShareApplyDialog
          key={join.id}
          link={join.link}
          onClose={() => setJoin(null)}
          onNewTask={openNewTask}
        />
      )}
      {activeInvitation && (
        <ProviderShareInvitationDialog
          key={`${activeInvitation.memberId}:${activeInvitation.invitedAt}`}
          invitation={activeInvitation}
          onClose={closeActiveInvitation}
          onNewTask={openNewTask}
          onPhaseChange={(phase) => { invitationPhaseRef.current = phase; }}
        />
      )}
    </>
  );
}
