import {
  Activity,
  ArrowLeft,
  ArrowRight,
  BellRing,
  Bot,
  ChevronRight,
  CircleCheck,
  CircleHelp,
  Flag,
  ListOrdered,
  PauseCircle,
  RefreshCw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  OrcaBoardCallerRole,
  OrcaBoardChannelKind,
  OrcaBoardPendingReviewItem,
} from '@cindy/maker-shared/orca-peer-board-sync';
import { Button } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { cn } from '@/lib/utils';
import {
  buildBezierConnector,
  buildPeerBoardMembers,
  buildPeerBoardTimelineItems,
  computePeerBoardFlowLayout,
  computePeerBoardMapLayout,
  computePeerBoardRecipientQueue,
  isInvalidatedBoardStatus,
  SYSTEM_REVIEW_SENDER_ID,
  type PeerBoardMemberInfo,
  type PeerBoardReceiptPresentation,
  type PeerBoardStreamFilter,
  type PeerBoardTimelineItem,
} from './orcaPeerBoardModel';
import { useOrcaPeerBoardSync } from './useOrcaPeerBoardSync';
import type { WorkerTeamExistingMember } from './workerTeamDraft';
import './orca-peer-board.css';

const VIRTUAL_ROW_HEIGHT = 96;
const VIRTUAL_OVERSCAN = 6;

export interface OrcaPeerBoardViewProps {
  open: boolean;
  enabled: boolean;
  teamId: string;
  accountScopeId?: string;
  callerSessionId: string;
  callerRole: OrcaBoardCallerRole;
  leadSessionId: string;
  leadName: string;
  leadComputerName: string;
  leadRemote?: boolean;
  existingMembers?: readonly WorkerTeamExistingMember[];
  localDeviceLabel: string;
  resolveDeviceName?: (deviceId: string) => string | null;
  onBack: () => void;
  onClose: () => void;
  onEscapeInterceptorChange?: (handler: (() => boolean) | null) => void;
}

type BoardViewMode = 'map' | 'center';
type SidebarPanelMode = 'flow' | 'trace';

function formatBoardClock(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '--:--:--';
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function OrcaPeerBoardView({
  open,
  enabled,
  teamId,
  accountScopeId,
  callerSessionId,
  callerRole,
  leadSessionId,
  leadName,
  leadComputerName,
  leadRemote,
  existingMembers,
  localDeviceLabel,
  resolveDeviceName,
  onBack,
  onClose,
  onEscapeInterceptorChange,
}: OrcaPeerBoardViewProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const svgPrefix = useId();
  const [viewMode, setViewMode] = useState<BoardViewMode>('map');
  const [channelKind, setChannelKind] = useState<OrcaBoardChannelKind | null>(null);
  const [streamFilter, setStreamFilter] = useState<PeerBoardStreamFilter>('all');
  const [sidebarMode, setSidebarMode] = useState<SidebarPanelMode>('flow');
  const [followLatest, setFollowLatest] = useState(true);
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [queuePopoverSessionId, setQueuePopoverSessionId] = useState<string | null>(null);
  const [streamScrollTop, setStreamScrollTop] = useState(0);
  const [streamViewportHeight, setStreamViewportHeight] = useState(540);
  const streamScrollRef = useRef<HTMLDivElement | null>(null);

  const sync = useOrcaPeerBoardSync({
    open,
    enabled,
    accountScopeId,
    teamId,
    callerSessionId,
    callerRole,
    channelKind,
  });

  const extraSessionIds = useMemo(() => {
    const ids = new Set<string>();
    for (const link of sync.state.links) {
      ids.add(link.memberASessionId);
      ids.add(link.memberBSessionId);
    }
    for (const id of sync.state.orderedMessageIds) {
      const m = sync.state.messagesById[id];
      if (!m) continue;
      ids.add(m.senderSessionId);
      ids.add(m.recipientSessionId);
    }
    for (const review of sync.pendingReviews) {
      ids.add(review.report.senderSessionId);
      ids.add(review.report.recipientSessionId);
      for (const corr of review.pendingCorrections) {
        ids.add(corr.senderSessionId);
        ids.add(corr.recipientSessionId);
      }
      for (const pair of Object.values(review.receiptsByCorrectionId)) {
        if (pair.lead?.targetSessionId) ids.add(pair.lead.targetSessionId);
        if (pair.reporter?.targetSessionId) ids.add(pair.reporter.targetSessionId);
      }
    }
    return [...ids];
  }, [sync.pendingReviews, sync.state.links, sync.state.messagesById, sync.state.orderedMessageIds]);

  const members = useMemo(
    () =>
      buildPeerBoardMembers({
        leadSessionId,
        leadName,
        leadComputerName,
        leadRemote,
        existingMembers,
        localDeviceLabel,
        resolveDeviceName,
        extraSessionIds,
      }),
    [
      existingMembers,
      extraSessionIds,
      leadComputerName,
      leadName,
      leadRemote,
      leadSessionId,
      localDeviceLabel,
      resolveDeviceName,
    ],
  );

  const memberBySessionId = useMemo(() => {
    const map: Record<string, PeerBoardMemberInfo> = {};
    for (const m of members) map[m.sessionId] = m;
    return map;
  }, [members]);

  const displayNameOf = useCallback(
    (sessionId: string): string => {
      if (sessionId === SYSTEM_REVIEW_SENDER_ID) return t('orca.peerBoard.systemNoticeSender');
      const m = memberBySessionId[sessionId];
      if (!m) return sessionId;
      return m.disambiguator ? `${m.displayName} (${m.disambiguator})` : m.displayName;
    },
    [memberBySessionId, t],
  );

  const timelineItems = useMemo(
    () =>
      buildPeerBoardTimelineItems({
        state: sync.state,
        pendingReviews: sync.pendingReviews,
        leadSessionId,
        filter: streamFilter,
      }),
    [leadSessionId, streamFilter, sync.pendingReviews, sync.state],
  );

  const itemById = useMemo(() => {
    const map: Record<string, PeerBoardTimelineItem> = {};
    for (const item of timelineItems) map[item.id] = item;
    return map;
  }, [timelineItems]);

  const effectiveFocusedItem: PeerBoardTimelineItem | null = useMemo(() => {
    if (timelineItems.length === 0) return null;
    if (followLatest) return timelineItems[0] ?? null;
    if (focusedItemId && itemById[focusedItemId]) return itemById[focusedItemId]!;
    return timelineItems[0] ?? null;
  }, [focusedItemId, followLatest, itemById, timelineItems]);

  const effectiveFocusedId = effectiveFocusedItem?.id ?? null;

  useEffect(() => {
    setQueuePopoverSessionId(null);
    setSidebarMode('flow');
    setFocusedItemId(null);
    setFollowLatest(true);
    setStreamScrollTop(0);
    if (streamScrollRef.current) streamScrollRef.current.scrollTop = 0;
  }, [teamId, channelKind]);

  useEffect(() => {
    const el = streamScrollRef.current;
    if (!el) return undefined;
    const updateHeight = () => {
      if (el.clientHeight > 0) setStreamViewportHeight(el.clientHeight);
    };
    updateHeight();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, [sidebarMode]);

  const openTraceForItem = useCallback(
    (item: PeerBoardTimelineItem) => {
      setFocusedItemId(item.id);
      setFollowLatest(false);
      setQueuePopoverSessionId(null);
      setSidebarMode('trace');
      const targetMessageId = item.kind === 'message' ? item.id : item.reportMessageId;
      void sync.loadMessageDetail(targetMessageId);
    },
    [sync],
  );

  const focusItem = useCallback((itemId: string) => {
    setFocusedItemId(itemId);
    setFollowLatest(false);
    setQueuePopoverSessionId(null);
  }, []);

  useEffect(() => {
    if (!onEscapeInterceptorChange) return undefined;
    const handler = (): boolean => {
      if (queuePopoverSessionId !== null) {
        setQueuePopoverSessionId(null);
        return true;
      }
      if (sidebarMode === 'trace') {
        setSidebarMode('flow');
        return true;
      }
      onBack();
      return true;
    };
    onEscapeInterceptorChange(handler);
    return () => onEscapeInterceptorChange(null);
  }, [onBack, onEscapeInterceptorChange, queuePopoverSessionId, sidebarMode]);

  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      if (timelineItems.length === 0) return;
      const target = event.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) {
        return;
      }
      const curIdx = effectiveFocusedId
        ? timelineItems.findIndex((it) => it.id === effectiveFocusedId)
        : 0;
      const step = event.key === 'ArrowRight' ? 1 : -1;
      const nextIdx = ((curIdx < 0 ? 0 : curIdx) + step + timelineItems.length) % timelineItems.length;
      const nextItem = timelineItems[nextIdx];
      if (!nextItem) return;
      event.preventDefault();
      focusItem(nextItem.id);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [effectiveFocusedId, focusItem, open, timelineItems]);

  const formatReceiptLabel = useCallback(
    (receipt: PeerBoardReceiptPresentation): string => {
      switch (receipt.tone) {
        case 'accepted':
          return t('orca.peerBoard.receipt.accepted');
        case 'active':
          return t('orca.peerBoard.receipt.active');
        case 'queued':
          if (receipt.paused) {
            return receipt.queuePosition !== null
              ? t('orca.peerBoard.receipt.queuedPausedPos', { position: receipt.queuePosition })
              : t('orca.peerBoard.receipt.queuedPaused');
          }
          if (receipt.held) {
            return receipt.queuePosition !== null
              ? t('orca.peerBoard.receipt.queuedHeldPos', { position: receipt.queuePosition })
              : t('orca.peerBoard.receipt.queuedHeld');
          }
          return receipt.queuePosition !== null
            ? t('orca.peerBoard.receipt.queuedPos', { position: receipt.queuePosition })
            : t('orca.peerBoard.receipt.queued');
        case 'triggered':
          return t('orca.peerBoard.receipt.triggered');
        case 'unknown':
          return t('orca.peerBoard.receipt.unknown');
        case 'blocked':
          return t('orca.peerBoard.receipt.blocked');
        case 'rejected':
          return receipt.errorCode === 'DELIVERY_REMOVED'
            ? t('orca.peerBoard.receipt.removed')
            : t('orca.peerBoard.receipt.rejected');
        case 'cancelled':
          return t('orca.peerBoard.receipt.cancelled');
        case 'merged':
          return t('orca.peerBoard.receipt.merged');
        case 'skipped':
          return t('orca.peerBoard.receipt.skippedInactive');
        default:
          return t('orca.peerBoard.receipt.pending');
      }
    },
    [t],
  );

  const renderReceiptIcon = (tone: PeerBoardReceiptPresentation['tone']) => {
    if (tone === 'accepted') return <CircleCheck size={12} aria-hidden />;
    if (tone === 'queued' || tone === 'active') return <ListOrdered size={12} aria-hidden />;
    if (tone === 'triggered') return <BellRing size={12} aria-hidden />;
    if (tone === 'unknown') return <CircleHelp size={12} aria-hidden />;
    if (tone === 'blocked' || tone === 'rejected' || tone === 'cancelled') return <XCircle size={12} aria-hidden />;
    return <Activity size={12} aria-hidden />;
  };

  const mapLayout = useMemo(
    () =>
      computePeerBoardMapLayout({
        members,
        links: sync.state.links,
        items: timelineItems,
        focusedItem: effectiveFocusedItem,
        state: sync.state,
        pendingReviews: sync.pendingReviews,
      }),
    [effectiveFocusedItem, members, sync.pendingReviews, sync.state, timelineItems],
  );

  const flowLayout = useMemo(
    () =>
      computePeerBoardFlowLayout({
        members,
        state: sync.state,
        pendingReviews: sync.pendingReviews,
      }),
    [members, sync.pendingReviews, sync.state],
  );

  const recipientQueueSnapshot = useMemo(
    () =>
      queuePopoverSessionId
        ? computePeerBoardRecipientQueue({
            sessionId: queuePopoverSessionId,
            state: sync.state,
            pendingReviews: sync.pendingReviews,
          })
        : null,
    [queuePopoverSessionId, sync.pendingReviews, sync.state],
  );

  const activePendingReviewForItem = useCallback(
    (item: PeerBoardTimelineItem | null): OrcaBoardPendingReviewItem | null => {
      if (!item) return null;
      if (item.kind === 'review_notice') {
        return sync.pendingReviews.find((r) => r.report.id === item.reportMessageId) ?? null;
      }
      if (item.pendingReview) return item.pendingReview;
      if (item.message.correctsMessageId) {
        return (
          sync.pendingReviews.find((r) =>
            r.pendingCorrections.some((c) => c.id === item.id)
            || Boolean(r.receiptsByCorrectionId[item.id]),
          ) ?? null
        );
      }
      return null;
    },
    [sync.pendingReviews],
  );

  const focusedPendingReview = useMemo(
    () => activePendingReviewForItem(effectiveFocusedItem),
    [activePendingReviewForItem, effectiveFocusedItem],
  );

  const totalItemsCount = timelineItems.length;
  const startRowIndex = Math.max(0, Math.floor(streamScrollTop / VIRTUAL_ROW_HEIGHT) - VIRTUAL_OVERSCAN);
  const visibleRowCount = Math.ceil(streamViewportHeight / VIRTUAL_ROW_HEIGHT) + VIRTUAL_OVERSCAN * 2;
  const endRowIndex = Math.min(totalItemsCount, startRowIndex + visibleRowCount);
  const virtualRows = timelineItems.slice(startRowIndex, endRowIndex);
  const totalVirtualHeight = totalItemsCount * VIRTUAL_ROW_HEIGHT;

  const hubReasonText = useMemo(() => {
    if (!effectiveFocusedItem) return t('orca.peerBoard.hub.idle');
    if (effectiveFocusedItem.kind === 'review_notice') {
      return effectiveFocusedItem.reportStatus === 'resolved'
        ? t('orca.peerBoard.hub.reviewResolved')
        : t('orca.peerBoard.hub.reviewTriggered');
    }
    if (effectiveFocusedItem.receipt.tone === 'blocked') return t('orca.peerBoard.hub.disconnected');
    if (effectiveFocusedItem.receipt.tone === 'cancelled') return t('orca.peerBoard.hub.cancelled');
    if (effectiveFocusedItem.receipt.tone === 'merged') return t('orca.peerBoard.hub.merged');
    if (effectiveFocusedItem.unaddressedCorrectionCount > 0) {
      return t('orca.peerBoard.hub.reportNeedsReview', { count: effectiveFocusedItem.unaddressedCorrectionCount });
    }
    if (effectiveFocusedItem.message.messageKind === 'correction') {
      return focusedPendingReview
        ? t('orca.peerBoard.hub.correctionAdopted')
        : t('orca.peerBoard.hub.correctionUnadopted');
    }
    if (effectiveFocusedItem.message.channelKind === 'lead_report') return t('orca.peerBoard.hub.directReport');
    return t('orca.peerBoard.hub.peerLinked');
  }, [effectiveFocusedItem, focusedPendingReview, t]);

  const flowRouteSvg = useMemo(() => {
    if (!effectiveFocusedItem) return null;
    const hubCenterY = flowLayout.hubTop + Math.round(flowLayout.hubHeight / 2);
    if (effectiveFocusedItem.kind === 'review_notice') {
      const targetNode = flowLayout.nodeBySessionId[effectiveFocusedItem.recipientSessionId];
      if (!targetNode) return null;
      const startX = targetNode.side === 'right' ? flowLayout.hubRight : flowLayout.hubLeft;
      const path = buildBezierConnector(startX, hubCenterY - 12, targetNode.edgeX, targetNode.y);
      return (
        <path
          key={`flow-alert:${effectiveFocusedItem.id}`}
          d={path}
          className={
            effectiveFocusedItem.receipt.tone === 'rejected'
              ? 'peer-board-edge-blocked'
              : 'peer-board-edge-alert'
          }
          markerEnd={
            effectiveFocusedItem.receipt.tone === 'unknown'
              ? undefined
              : `url(#${svgPrefix}-arr-warn)`
          }
        />
      );
    }
    const senderNode = flowLayout.nodeBySessionId[effectiveFocusedItem.senderSessionId];
    const recipientNode = flowLayout.nodeBySessionId[effectiveFocusedItem.recipientSessionId];
    if (!senderNode || !recipientNode) return null;
    const sameSide = senderNode.side === recipientNode.side;
    const offset = sameSide ? (senderNode.y > recipientNode.y ? 16 : -16) : 0;
    const inEdgeX = senderNode.side === 'right' ? flowLayout.hubRight : flowLayout.hubLeft;
    const outEdgeX = recipientNode.side === 'right' ? flowLayout.hubRight : flowLayout.hubLeft;
    const inPath = buildBezierConnector(senderNode.edgeX, senderNode.y, inEdgeX, hubCenterY + offset);
    const outPath = buildBezierConnector(outEdgeX, hubCenterY - offset, recipientNode.edgeX, recipientNode.y);
    const blocked = effectiveFocusedItem.receipt.tone === 'blocked' || effectiveFocusedItem.receipt.tone === 'cancelled';
    return (
      <g key={`flow-msg:${effectiveFocusedItem.id}`}>
        <path d={inPath} className={blocked ? 'peer-board-edge-blocked' : 'peer-board-edge-primary'} />
        {!blocked && (
          <path
            d={outPath}
            className="peer-board-edge-primary"
            markerEnd={
              effectiveFocusedItem.receipt.tone === 'unknown'
                ? undefined
                : `url(#${svgPrefix}-arr-info)`
            }
          />
        )}
      </g>
    );
  }, [effectiveFocusedItem, flowLayout, svgPrefix]);

  const mapBellBadges = useMemo(() => {
    const badges: Array<{
      key: string;
      sessionId: string;
      itemId: string;
      role: 'lead' | 'reporter';
      receipt: PeerBoardReceiptPresentation;
    }> = [];
    if (!effectiveFocusedItem) return badges;
    if (effectiveFocusedItem.kind === 'review_notice') {
      badges.push({
        key: `${effectiveFocusedItem.id}:self`,
        sessionId: effectiveFocusedItem.recipientSessionId,
        itemId: effectiveFocusedItem.id,
        role: effectiveFocusedItem.recipientRole,
        receipt: effectiveFocusedItem.receipt,
      });
      if (effectiveFocusedItem.otherReceipt && effectiveFocusedItem.otherRecipientSessionId) {
        badges.push({
          key: `${effectiveFocusedItem.id}:other`,
          sessionId: effectiveFocusedItem.otherRecipientSessionId,
          itemId: `notice:${effectiveFocusedItem.reportMessageId}:${effectiveFocusedItem.correctionMessageId}:${effectiveFocusedItem.otherRecipientRole}`,
          role: effectiveFocusedItem.otherRecipientRole,
          receipt: effectiveFocusedItem.otherReceipt.receipt,
        });
      }
      return badges;
    }
    if (focusedPendingReview) {
      const firstCorrId =
        focusedPendingReview.pendingCorrections[0]?.id
        ?? Object.keys(focusedPendingReview.receiptsByCorrectionId)[0];
      if (firstCorrId) {
        const leadNoticeId = `notice:${focusedPendingReview.report.id}:${firstCorrId}:lead`;
        const reporterNoticeId = `notice:${focusedPendingReview.report.id}:${firstCorrId}:reporter`;
        const leadNotice = itemById[leadNoticeId];
        const reporterNotice = itemById[reporterNoticeId];
        if (leadNotice && leadNotice.kind === 'review_notice') {
          badges.push({
            key: leadNotice.id,
            sessionId: leadNotice.recipientSessionId,
            itemId: leadNotice.id,
            role: 'lead',
            receipt: leadNotice.receipt,
          });
        }
        if (reporterNotice && reporterNotice.kind === 'review_notice') {
          badges.push({
            key: reporterNotice.id,
            sessionId: reporterNotice.recipientSessionId,
            itemId: reporterNotice.id,
            role: 'reporter',
            receipt: reporterNotice.receipt,
          });
        }
      }
    }
    return badges;
  }, [effectiveFocusedItem, focusedPendingReview, itemById]);

  const roleStateOf = useCallback(
    (sessionId: string): 'idle' | 'sender' | 'receiver' | 'alerted' => {
      if (!effectiveFocusedItem) return 'idle';
      if (effectiveFocusedItem.kind === 'review_notice') {
        if (effectiveFocusedItem.recipientSessionId === sessionId) return 'alerted';
        if (effectiveFocusedItem.otherRecipientSessionId === sessionId) return 'alerted';
        return 'idle';
      }
      if (effectiveFocusedItem.senderSessionId === sessionId) return 'sender';
      if (effectiveFocusedItem.recipientSessionId === sessionId) return 'receiver';
      return 'idle';
    },
    [effectiveFocusedItem],
  );

  const isDisabledError =
    !enabled
    || sync.state.resetReason === 'feature_disabled'
    || sync.errorCode === 'FEATURE_DISABLED'
    || sync.errorCode === 'PEER_COLLAB_DISABLED';
  const isUnauthorizedError =
    sync.state.resetReason === 'unauthorized'
    || sync.errorCode === 'NOT_AUTHORIZED';
  const isTeamDeletedError =
    sync.state.resetReason === 'team_deleted'
    || sync.errorCode === 'TEAM_NOT_FOUND';

  return (
    <div
      className="peer-board-shell flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="orca-peer-board-view"
      data-view-mode={viewMode}
      data-channel-kind={channelKind ?? 'all'}
      data-reduced-motion={reducedMotion ? 'true' : 'false'}
      data-snapshot-loading={sync.state.loadingSnapshot ? 'true' : 'false'}
      data-snapshot-token={String(sync.state.snapshotLoadToken)}
      data-after-seq={sync.state.cursor ? String(sync.state.cursor.afterSeq) : ''}
      data-board-epoch={sync.state.cursor ? String(sync.state.cursor.boardEpoch) : ''}
    >
      <header className="flex h-[64px] shrink-0 min-w-0 items-center gap-2.5 border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-4">
        <Button
          type="button"
          size="sm"
          variant="secondary"
          tone="quiet"
          className="shrink-0 gap-1"
          data-testid="orca-peer-board-back"
          onClick={onBack}
        >
          <ArrowLeft size={14} aria-hidden />
          {t('orca.peerBoard.backToTeam')}
        </Button>
        <div className="min-w-0">
          <h2 className="truncate text-15 font-semibold text-[var(--text-primary)]">
            {t('orca.peerBoard.title')}
          </h2>
          <p className="truncate text-11 text-[var(--text-secondary)] tabular-nums">
            {t('orca.peerBoard.subtitle', {
              members: members.length,
              messages: sync.state.totalAuthorizedCount,
            })}
          </p>
        </div>

        <div className="ml-auto flex shrink-0 items-center gap-2">
          <div
            className="inline-flex rounded-lg bg-[var(--surface-chip)] p-0.5"
            role="group"
            aria-label={t('orca.peerBoard.viewModeGroup')}
          >
            <button
              type="button"
              data-testid="orca-peer-board-view-map"
              aria-pressed={viewMode === 'map'}
              onClick={() => setViewMode('map')}
              className={cn(
                'rounded-md px-2.5 py-1 text-12 font-medium transition-colors',
                viewMode === 'map'
                  ? 'bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              {t('orca.peerBoard.view.map')}
            </button>
            <button
              type="button"
              data-testid="orca-peer-board-view-center"
              aria-pressed={viewMode === 'center'}
              onClick={() => setViewMode('center')}
              className={cn(
                'rounded-md px-2.5 py-1 text-12 font-medium transition-colors',
                viewMode === 'center'
                  ? 'bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-sm'
                  : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
              )}
            >
              {t('orca.peerBoard.view.center')}
            </button>
          </div>

          <div
            className="inline-flex rounded-lg bg-[var(--surface-chip)] p-0.5"
            role="group"
            aria-label={t('orca.peerBoard.channelGroup')}
          >
            {(
              [
                [null, 'all', t('orca.peerBoard.channel.all')],
                ['peer', 'peer', t('orca.peerBoard.channel.peer')],
                ['lead_report', 'lead_report', t('orca.peerBoard.channel.leadReport')],
              ] as const
            ).map(([kind, testKey, label]) => (
              <button
                key={testKey}
                type="button"
                data-testid={`orca-peer-board-channel-${testKey}`}
                aria-pressed={channelKind === kind}
                onClick={() => setChannelKind(kind)}
                className={cn(
                  'rounded-md px-2 py-1 text-12 font-medium transition-colors',
                  channelKind === kind
                    ? 'bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-sm'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                {label}
              </button>
            ))}
          </div>

          <button
            type="button"
            data-testid="orca-peer-board-follow-toggle"
            aria-pressed={followLatest}
            onClick={() => {
              setFollowLatest((prev) => !prev);
              if (!followLatest && timelineItems[0]) {
                setFocusedItemId(timelineItems[0].id);
              }
            }}
            className={cn(
              'inline-flex h-7 items-center gap-1.5 rounded-full border px-2.5 text-12 font-medium',
              followLatest
                ? 'border-[var(--status-info)] bg-[var(--surface-elevated)] text-[var(--status-info)]'
                : 'border-[var(--border-default)] bg-[var(--surface-elevated)] text-[var(--text-secondary)]',
            )}
          >
            <span
              className={cn(
                'h-2 w-2 rounded-full',
                followLatest ? 'bg-[var(--status-info)]' : 'bg-[var(--text-tertiary)]',
              )}
              aria-hidden
            />
            {t('orca.peerBoard.followLatest')}
          </button>

          <Button
            type="button"
            size="sm"
            variant="secondary"
            tone="quiet"
            className="w-7 px-0"
            data-testid="orca-peer-board-reload"
            aria-label={t('orca.peerBoard.reload')}
            onClick={() => void sync.reload()}
          >
            <RefreshCw size={14} aria-hidden />
          </Button>

          <Button
            type="button"
            size="sm"
            variant="secondary"
            tone="quiet"
            className="w-7 px-0"
            data-testid="orca-peer-board-close"
            aria-label={t('orca.teamView.close')}
            onClick={onClose}
          >
            <X size={16} aria-hidden />
          </Button>
        </div>
      </header>

      {(isDisabledError || isUnauthorizedError || isTeamDeletedError) ? (
        <div
          className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center"
          data-testid="orca-peer-board-terminal-banner"
          data-error-code={sync.errorCode ?? sync.state.resetReason ?? ''}
        >
          <ShieldAlert size={28} className="text-[var(--warning-fg)]" aria-hidden />
          <p className="text-14 font-medium text-[var(--text-primary)]">
            {isDisabledError
              ? t('orca.peerBoard.state.disabled')
              : isUnauthorizedError
                ? t('orca.peerBoard.state.unauthorized')
                : t('orca.peerBoard.state.teamDeleted')}
          </p>
          <Button type="button" size="sm" variant="secondary" onClick={onBack}>
            {t('orca.peerBoard.backToTeam')}
          </Button>
        </div>
      ) : (
        <div className="grid min-h-0 flex-1 grid-cols-1 lg:grid-cols-[minmax(0,1fr)_372px]">
          <section
            className="peer-board-canvas flex min-h-0 flex-col border-b border-[var(--border-default)] lg:border-b-0 lg:border-r"
            aria-label={viewMode === 'map' ? t('orca.peerBoard.view.map') : t('orca.peerBoard.view.center')}
          >
            <div className="z-[3] flex shrink-0 items-center justify-between gap-2 px-4 py-2 text-12 text-[var(--text-secondary)]">
              <div className="flex min-w-0 items-center gap-2">
                {sync.state.loadingSnapshot && <Spinner size={14} />}
                <span className="truncate">
                  {effectiveFocusedItem
                    ? `${displayNameOf(effectiveFocusedItem.senderSessionId)} → ${displayNameOf(effectiveFocusedItem.recipientSessionId)}`
                    : t('orca.peerBoard.canvasEmptyHint')}
                </span>
              </div>
              {sync.pendingReviews.length > 0 && (
                <span
                  data-testid="orca-peer-board-pending-reviews-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--warning-bg-soft)] px-2.5 py-0.5 text-11 font-medium text-[var(--warning-fg)] tabular-nums"
                >
                  <BellRing size={12} aria-hidden />
                  {t('orca.peerBoard.pendingReviewsBadge', { count: sync.pendingReviews.length })}
                </span>
              )}
            </div>

            {sync.errorMessage && (
              <div
                role="alert"
                data-testid="orca-peer-board-error-bar"
                className="mx-4 mb-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--error-border)] bg-[var(--error-bg)] px-3 py-1.5 text-12 text-[var(--error-fg)]"
              >
                <span className="truncate">{sync.errorMessage}</span>
                <Button type="button" size="sm" variant="secondary" tone="quiet" onClick={() => void sync.reload()}>
                  {t('orca.peerBoard.retry')}
                </Button>
              </div>
            )}

            <div className="relative min-h-0 flex-1 overflow-auto">
              {viewMode === 'map' ? (
                <div
                  className="relative mx-auto"
                  data-testid="orca-peer-board-map-stage"
                  style={{ width: `${mapLayout.width}px`, height: `${mapLayout.height}px` }}
                >
                  <svg
                    className="peer-board-routes"
                    viewBox={`0 0 ${mapLayout.width} ${mapLayout.height}`}
                    aria-hidden="true"
                  >
                    <defs>
                      <marker
                        id={`${svgPrefix}-arr-info`}
                        viewBox="0 0 10 12"
                        refX="8"
                        refY="6"
                        markerWidth="10"
                        markerHeight="12"
                        markerUnits="userSpaceOnUse"
                        orient="auto"
                      >
                        <path
                          d="M2 1.5L8 6l-6 4.5"
                          fill="none"
                          stroke="var(--status-info)"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </marker>
                      <marker
                        id={`${svgPrefix}-arr-warn`}
                        viewBox="0 0 10 12"
                        refX="8"
                        refY="6"
                        markerWidth="10"
                        markerHeight="12"
                        markerUnits="userSpaceOnUse"
                        orient="auto"
                      >
                        <path
                          d="M2 1.5L8 6l-6 4.5"
                          fill="none"
                          stroke="var(--warning-fg)"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </marker>
                    </defs>
                    {mapLayout.edges.map((edge) => {
                      const cls =
                        edge.blocked
                          ? 'peer-board-edge-blocked'
                          : edge.kind === 'alert'
                            ? 'peer-board-edge-alert'
                            : edge.kind === 'primary'
                              ? 'peer-board-edge-primary'
                              : edge.kind === 'secondary'
                                ? 'peer-board-edge-secondary'
                                : edge.kind === 'link'
                                  ? 'peer-board-edge-link'
                                  : 'peer-board-edge-history';
                      const marker =
                        edge.unknown || edge.blocked || edge.kind === 'history' || edge.kind === 'link'
                          ? undefined
                          : edge.kind === 'alert'
                            ? `url(#${svgPrefix}-arr-warn)`
                            : `url(#${svgPrefix}-arr-info)`;
                      return (
                        <path
                          key={edge.id}
                          d={edge.path}
                          className={cls}
                          data-edge-kind={edge.kind}
                          markerEnd={marker}
                        />
                      );
                    })}
                  </svg>

                  {mapLayout.nodes.map((node) => {
                    const roleState = roleStateOf(node.member.sessionId);
                    const isOpen = queuePopoverSessionId === node.member.sessionId;
                    const paused = Boolean(sync.state.liveQueue?.queuePausedBySession[node.member.sessionId]);
                    return (
                      <button
                        key={node.member.sessionId}
                        type="button"
                        data-testid={`orca-peer-board-node-${node.member.sessionId}`}
                        data-busy={node.busy ? 'true' : 'false'}
                        data-paused={paused ? 'true' : 'false'}
                        data-queue-count={String(node.queueCount)}
                        data-role-state={roleState}
                        data-open={isOpen ? 'true' : 'false'}
                        aria-label={t('orca.peerBoard.inspectMemberQueue', { name: node.member.displayName })}
                        className="peer-board-map-node"
                        style={{ left: `${node.x}px`, top: `${node.y}px` }}
                        onClick={() =>
                          setQueuePopoverSessionId((prev) =>
                            prev === node.member.sessionId ? null : node.member.sessionId,
                          )
                        }
                      >
                        <span
                          className="peer-board-node-coin"
                          data-lead={node.isLead ? 'true' : 'false'}
                          data-busy={node.busy ? 'true' : 'false'}
                        >
                          {node.isLead ? <Flag size={16} aria-hidden /> : <Bot size={16} aria-hidden />}
                          {node.queueCount > 0 && (
                            <span
                              className="peer-board-queue-badge tabular-nums"
                              data-testid={`orca-peer-board-queue-badge-${node.member.sessionId}`}
                            >
                              {node.queueCount}
                            </span>
                          )}
                        </span>
                        <span className="max-w-[128px] truncate text-12 font-semibold text-[var(--text-primary)]">
                          {node.member.displayName}
                        </span>
                        <span className="max-w-[128px] truncate text-11 text-[var(--text-secondary)]">
                          {paused ? t('orca.peerBoard.memberPaused') : node.member.computerName}
                        </span>
                      </button>
                    );
                  })}

                  {mapLayout.triggerPoint && effectiveFocusedItem && (
                    <button
                      type="button"
                      data-testid="orca-peer-board-trigger-chip"
                      className="peer-board-trigger-chip"
                      style={{
                        left: `${mapLayout.triggerPoint.x}px`,
                        top: `${mapLayout.triggerPoint.y}px`,
                      }}
                      onClick={() => openTraceForItem(effectiveFocusedItem)}
                    >
                      <BellRing size={13} aria-hidden />
                      {t('orca.peerBoard.reviewTriggerLabel')}
                    </button>
                  )}

                  {mapBellBadges.map((bell) => {
                    const node = mapLayout.nodeBySessionId[bell.sessionId];
                    if (!node) return null;
                    return (
                      <button
                        key={bell.key}
                        type="button"
                        data-testid={`orca-peer-board-bell-${bell.role}`}
                        data-tone={bell.receipt.tone}
                        className="peer-board-bell-pill"
                        style={{ left: `${node.x}px`, top: `${node.y + 44}px` }}
                        onClick={() => {
                          const target = itemById[bell.itemId];
                          if (target) openTraceForItem(target);
                        }}
                      >
                        <BellRing size={11} aria-hidden />
                        <span>{formatReceiptLabel(bell.receipt)}</span>
                      </button>
                    );
                  })}

                  {recipientQueueSnapshot && mapLayout.nodeBySessionId[recipientQueueSnapshot.sessionId] && (
                    <div
                      role="dialog"
                      data-testid="orca-peer-board-queue-popover"
                      data-session-id={recipientQueueSnapshot.sessionId}
                      aria-label={t('orca.peerBoard.queuePopoverTitle', {
                        name: displayNameOf(recipientQueueSnapshot.sessionId),
                      })}
                      className="peer-board-queue-popover"
                      style={{
                        left: `${Math.max(16, Math.min(mapLayout.width - 300, mapLayout.nodeBySessionId[recipientQueueSnapshot.sessionId]!.x - 142))}px`,
                        top: `${Math.max(16, Math.min(mapLayout.height - 260, mapLayout.nodeBySessionId[recipientQueueSnapshot.sessionId]!.y + 52))}px`,
                      }}
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-default)] px-3 py-2">
                        <div className="min-w-0">
                          <div className="truncate text-13 font-semibold text-[var(--text-primary)]">
                            {displayNameOf(recipientQueueSnapshot.sessionId)}
                          </div>
                          <div className="flex items-center gap-1.5 text-11 text-[var(--text-secondary)] tabular-nums">
                            <span>
                              {recipientQueueSnapshot.busy
                                ? t('orca.peerBoard.memberBusy')
                                : t('orca.peerBoard.memberIdle')}
                            </span>
                            {recipientQueueSnapshot.paused && (
                              <span className="inline-flex items-center gap-0.5 text-[var(--warning-fg)]">
                                <PauseCircle size={11} aria-hidden />
                                {t('orca.peerBoard.memberPaused')}
                              </span>
                            )}
                            <span>
                              · {t('orca.peerBoard.queueCountText', { count: recipientQueueSnapshot.entries.length })}
                            </span>
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          tone="quiet"
                          className="h-6 w-6 px-0"
                          aria-label={t('orca.teamView.close')}
                          onClick={() => setQueuePopoverSessionId(null)}
                        >
                          <X size={13} aria-hidden />
                        </Button>
                      </div>
                      <div className="overflow-y-auto p-2">
                        {recipientQueueSnapshot.entries.length === 0 ? (
                          <p className="px-2 py-3 text-center text-12 text-[var(--text-secondary)]">
                            {t('orca.peerBoard.queueEmpty')}
                          </p>
                        ) : (
                          <ul className="flex flex-col gap-1">
                            {recipientQueueSnapshot.entries.map((entry) => (
                              <li key={entry.key}>
                                <button
                                  type="button"
                                  data-testid={`orca-peer-board-queue-entry-${entry.messageId}`}
                                  onClick={() => focusItem(entry.itemId)}
                                  className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--surface-hover-soft)]"
                                >
                                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-11 font-semibold text-[var(--text-primary)] tabular-nums">
                                    {entry.displayPosition}
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-12 font-medium text-[var(--text-primary)]">
                                      {displayNameOf(entry.senderSessionId)}
                                      {entry.held ? ` · ${t('orca.peerBoard.receipt.heldShort')}` : ''}
                                    </span>
                                    <span className="block truncate text-11 text-[var(--text-secondary)]">
                                      {entry.summaryText || t('orca.peerBoard.summaryUnavailable')}
                                    </span>
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div
                  className="relative mx-auto"
                  data-testid="orca-peer-board-flow-stage"
                  style={{ width: `${flowLayout.width}px`, height: `${flowLayout.height}px` }}
                >
                  <svg
                    className="peer-board-routes"
                    viewBox={`0 0 ${flowLayout.width} ${flowLayout.height}`}
                    aria-hidden="true"
                  >
                    <defs>
                      <marker
                        id={`${svgPrefix}-arr-info`}
                        viewBox="0 0 10 12"
                        refX="8"
                        refY="6"
                        markerWidth="10"
                        markerHeight="12"
                        markerUnits="userSpaceOnUse"
                        orient="auto"
                      >
                        <path
                          d="M2 1.5L8 6l-6 4.5"
                          fill="none"
                          stroke="var(--status-info)"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </marker>
                      <marker
                        id={`${svgPrefix}-arr-warn`}
                        viewBox="0 0 10 12"
                        refX="8"
                        refY="6"
                        markerWidth="10"
                        markerHeight="12"
                        markerUnits="userSpaceOnUse"
                        orient="auto"
                      >
                        <path
                          d="M2 1.5L8 6l-6 4.5"
                          fill="none"
                          stroke="var(--warning-fg)"
                          strokeWidth="1.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      </marker>
                    </defs>
                    {flowRouteSvg}
                  </svg>

                  <div
                    className="peer-board-hub-card"
                    data-testid="orca-peer-board-hub-card"
                    data-alert={effectiveFocusedItem?.kind === 'review_notice' ? 'true' : 'false'}
                    data-blocked={effectiveFocusedItem?.receipt.tone === 'blocked' ? 'true' : 'false'}
                    style={{
                      left: `${flowLayout.hubLeft}px`,
                      top: `${flowLayout.hubTop}px`,
                      width: `${flowLayout.hubRight - flowLayout.hubLeft}px`,
                      height: `${flowLayout.hubHeight}px`,
                    }}
                  >
                    <span className="text-13 font-semibold text-[var(--text-primary)]">
                      {t('orca.peerBoard.hubTitle')}
                    </span>
                    <div className="flex flex-col items-center gap-1.5 text-center">
                      {effectiveFocusedItem?.kind === 'review_notice' ? (
                        <BellRing size={26} className="text-[var(--warning-fg)]" aria-hidden />
                      ) : effectiveFocusedItem?.receipt.tone === 'blocked' ? (
                        <XCircle size={26} className="text-[var(--error-fg)]" aria-hidden />
                      ) : (
                        <Activity size={26} className="text-[var(--status-info)]" aria-hidden />
                      )}
                      <span className="text-12 text-[var(--text-secondary)]">{hubReasonText}</span>
                    </div>
                    {effectiveFocusedItem ? (
                      <button
                        type="button"
                        data-testid="orca-peer-board-hub-trace"
                        onClick={() => openTraceForItem(effectiveFocusedItem)}
                        className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-chip)] px-3 py-1 text-12 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                      >
                        {t('orca.peerBoard.openTrace')}
                        <ChevronRight size={13} aria-hidden />
                      </button>
                    ) : (
                      <span className="text-11 text-[var(--text-tertiary)]">{t('orca.peerBoard.readOnlyNote')}</span>
                    )}
                  </div>

                  {flowLayout.nodes.map((node) => {
                    const roleState = roleStateOf(node.member.sessionId);
                    const isOpen = queuePopoverSessionId === node.member.sessionId;
                    const paused = Boolean(sync.state.liveQueue?.queuePausedBySession[node.member.sessionId]);
                    const arrivedReceipt =
                      effectiveFocusedItem && effectiveFocusedItem.recipientSessionId === node.member.sessionId
                        ? effectiveFocusedItem.receipt
                        : null;
                    return (
                      <button
                        key={node.member.sessionId}
                        type="button"
                        data-testid={`orca-peer-board-flow-node-${node.member.sessionId}`}
                        data-side={node.side}
                        data-busy={node.busy ? 'true' : 'false'}
                        data-paused={paused ? 'true' : 'false'}
                        data-queue-count={String(node.queueCount)}
                        data-role-state={roleState}
                        data-open={isOpen ? 'true' : 'false'}
                        className="peer-board-flow-actor"
                        style={{ left: `${node.x}px`, top: `${node.y - 30}px` }}
                        onClick={() =>
                          setQueuePopoverSessionId((prev) =>
                            prev === node.member.sessionId ? null : node.member.sessionId,
                          )
                        }
                      >
                        <span
                          className="peer-board-node-coin shrink-0"
                          data-lead={node.member.role === 'lead' ? 'true' : 'false'}
                          data-busy={node.busy ? 'true' : 'false'}
                        >
                          {node.member.role === 'lead' ? <Flag size={16} aria-hidden /> : <Bot size={16} aria-hidden />}
                          {node.queueCount > 0 && (
                            <span className="peer-board-queue-badge tabular-nums">{node.queueCount}</span>
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-13 font-semibold text-[var(--text-primary)]">
                            {node.member.displayName}
                          </span>
                          <span className="block truncate text-11 text-[var(--text-secondary)]">
                            {arrivedReceipt
                              ? formatReceiptLabel(arrivedReceipt)
                              : paused
                                ? t('orca.peerBoard.memberPaused')
                                : node.member.computerName}
                          </span>
                        </span>
                      </button>
                    );
                  })}

                  {recipientQueueSnapshot && flowLayout.nodeBySessionId[recipientQueueSnapshot.sessionId] && (
                    <div
                      role="dialog"
                      data-testid="orca-peer-board-queue-popover"
                      data-session-id={recipientQueueSnapshot.sessionId}
                      aria-label={t('orca.peerBoard.queuePopoverTitle', {
                        name: displayNameOf(recipientQueueSnapshot.sessionId),
                      })}
                      className="peer-board-queue-popover"
                      style={{
                        left: `${flowLayout.hubLeft + 26}px`,
                        top: `${Math.max(16, Math.min(flowLayout.height - 240, flowLayout.nodeBySessionId[recipientQueueSnapshot.sessionId]!.y - 24))}px`,
                      }}
                    >
                      <div className="flex items-center justify-between gap-2 border-b border-[var(--border-default)] px-3 py-2">
                        <div className="min-w-0">
                          <div className="truncate text-13 font-semibold text-[var(--text-primary)]">
                            {displayNameOf(recipientQueueSnapshot.sessionId)}
                          </div>
                          <div className="text-11 text-[var(--text-secondary)] tabular-nums">
                            {recipientQueueSnapshot.busy ? t('orca.peerBoard.memberBusy') : t('orca.peerBoard.memberIdle')}
                            {recipientQueueSnapshot.paused ? ` · ${t('orca.peerBoard.memberPaused')}` : ''}
                            {` · ${t('orca.peerBoard.queueCountText', { count: recipientQueueSnapshot.entries.length })}`}
                          </div>
                        </div>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          tone="quiet"
                          className="h-6 w-6 px-0"
                          aria-label={t('orca.teamView.close')}
                          onClick={() => setQueuePopoverSessionId(null)}
                        >
                          <X size={13} aria-hidden />
                        </Button>
                      </div>
                      <div className="overflow-y-auto p-2">
                        {recipientQueueSnapshot.entries.length === 0 ? (
                          <p className="px-2 py-3 text-center text-12 text-[var(--text-secondary)]">
                            {t('orca.peerBoard.queueEmpty')}
                          </p>
                        ) : (
                          <ul className="flex flex-col gap-1">
                            {recipientQueueSnapshot.entries.map((entry) => (
                              <li key={entry.key}>
                                <button
                                  type="button"
                                  onClick={() => focusItem(entry.itemId)}
                                  className="flex w-full items-start gap-2 rounded-lg px-2 py-1.5 text-left hover:bg-[var(--surface-hover-soft)]"
                                >
                                  <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-11 font-semibold tabular-nums">
                                    {entry.displayPosition}
                                  </span>
                                  <span className="min-w-0 flex-1">
                                    <span className="block truncate text-12 font-medium text-[var(--text-primary)]">
                                      {displayNameOf(entry.senderSessionId)}
                                      {entry.held ? ` · ${t('orca.peerBoard.receipt.heldShort')}` : ''}
                                    </span>
                                    <span className="block truncate text-11 text-[var(--text-secondary)]">
                                      {entry.summaryText || t('orca.peerBoard.summaryUnavailable')}
                                    </span>
                                  </span>
                                </button>
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="z-[3] flex shrink-0 flex-wrap items-center gap-4 border-t border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2 text-11 text-[var(--text-secondary)]">
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-full border-[1.5px] border-[var(--status-info)]" aria-hidden />
                {t('orca.peerBoard.legend.working')}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-0.5 w-4 bg-[var(--status-info)]" aria-hidden />
                {t('orca.peerBoard.legend.peerMessage')}
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-0.5 w-4 bg-[var(--warning-fg)]" aria-hidden />
                {t('orca.peerBoard.legend.systemNotice')}
              </span>
              <span className="ml-auto text-[var(--text-tertiary)]">
                {t('orca.peerBoard.legend.clickQueueHint')}
              </span>
            </div>
          </section>

          <aside className="flex min-h-0 flex-col bg-[var(--surface-elevated)]">
            {sidebarMode === 'flow' ? (
              <>
                <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-default)] px-4 py-2.5">
                  <h3 className="text-13 font-semibold text-[var(--text-primary)]">
                    {t('orca.peerBoard.streamTitle')}
                  </h3>
                  <div className="inline-flex rounded-lg bg-[var(--surface-chip)] p-0.5">
                    <button
                      type="button"
                      data-testid="orca-peer-board-filter-all"
                      aria-pressed={streamFilter === 'all'}
                      onClick={() => setStreamFilter('all')}
                      className={cn(
                        'rounded-md px-2 py-0.5 text-12 font-medium',
                        streamFilter === 'all'
                          ? 'bg-[var(--surface-elevated)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)]',
                      )}
                    >
                      {t('orca.peerBoard.filter.all')}
                    </button>
                    <button
                      type="button"
                      data-testid="orca-peer-board-filter-alerts"
                      aria-pressed={streamFilter === 'alerts'}
                      onClick={() => setStreamFilter('alerts')}
                      className={cn(
                        'rounded-md px-2 py-0.5 text-12 font-medium',
                        streamFilter === 'alerts'
                          ? 'bg-[var(--surface-elevated)] text-[var(--text-primary)]'
                          : 'text-[var(--text-secondary)]',
                      )}
                    >
                      {t('orca.peerBoard.filter.alerts')}
                    </button>
                  </div>
                </div>

                <div
                  ref={streamScrollRef}
                  data-testid="orca-peer-board-stream-list"
                  className="min-h-0 flex-1 overflow-y-auto px-3 py-2"
                  onScroll={(event) => setStreamScrollTop(event.currentTarget.scrollTop)}
                >
                  {totalItemsCount === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center p-6 text-center text-13 text-[var(--text-secondary)]">
                      {sync.state.loadingSnapshot
                        ? t('orca.peerBoard.loading')
                        : streamFilter === 'alerts'
                          ? t('orca.peerBoard.emptyAlerts')
                          : t('orca.peerBoard.emptyMessages')}
                    </div>
                  ) : (
                    <div className="relative" style={{ height: `${totalVirtualHeight}px` }}>
                      {virtualRows.map((item, offsetIdx) => {
                        const rowIndex = startRowIndex + offsetIdx;
                        const isFocused = item.id === effectiveFocusedId;
                        const isSystem = item.kind === 'review_notice';
                        return (
                          <div
                            key={item.id}
                            data-testid={`orca-peer-board-row-${item.id}`}
                            data-focused={isFocused ? 'true' : 'false'}
                            data-receipt-tone={item.receipt.tone}
                            style={{
                              position: 'absolute',
                              top: `${rowIndex * VIRTUAL_ROW_HEIGHT}px`,
                              left: 0,
                              right: 0,
                              height: `${VIRTUAL_ROW_HEIGHT - 6}px`,
                            }}
                            className={cn(
                              'flex flex-col justify-between rounded-xl border px-3 py-2 transition-colors',
                              isFocused
                                ? isSystem
                                  ? 'border-[var(--warning-fg)] bg-[var(--warning-bg-soft)]'
                                  : 'border-[var(--status-info)] bg-[var(--surface-hover-soft)]'
                                : 'border-[var(--border-default)] bg-[var(--surface)] hover:bg-[var(--surface-hover-soft)]',
                            )}
                          >
                            <button
                              type="button"
                              aria-pressed={isFocused}
                              onClick={() => focusItem(item.id)}
                              className="flex min-w-0 flex-1 flex-col gap-1 text-left"
                            >
                              <span className="flex w-full items-center gap-1.5 text-12">
                                {isSystem && <BellRing size={12} className="shrink-0 text-[var(--warning-fg)]" aria-hidden />}
                                <span className="truncate font-semibold text-[var(--text-primary)]">
                                  {displayNameOf(item.senderSessionId)}
                                </span>
                                <ArrowRight size={11} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
                                <span className="truncate font-semibold text-[var(--text-primary)]">
                                  {displayNameOf(item.recipientSessionId)}
                                </span>
                                {item.kind === 'message' && item.unaddressedCorrectionCount > 0 && (
                                  <span
                                    data-testid={`orca-peer-board-unaddressed-${item.id}`}
                                    className="shrink-0 rounded-full bg-[var(--warning-bg-soft)] px-1.5 py-0.5 text-10 font-semibold text-[var(--warning-fg)] tabular-nums"
                                  >
                                    {t('orca.peerBoard.tag.pendingCorrections', {
                                      count: item.unaddressedCorrectionCount,
                                    })}
                                  </span>
                                )}
                                {item.kind === 'message' && item.message.messageKind === 'correction' && (
                                  <span className="shrink-0 rounded-full bg-[var(--surface-chip)] px-1.5 py-0.5 text-10 font-medium text-[var(--text-secondary)]">
                                    {t('orca.peerBoard.tag.correction')}
                                  </span>
                                )}
                                <time className="ml-auto shrink-0 text-11 text-[var(--text-tertiary)] tabular-nums">
                                  {formatBoardClock(item.createdAt)}
                                </time>
                              </span>
                              <span className="line-clamp-1 text-12 text-[var(--text-secondary)]">
                                {item.kind === 'message' && item.invalidated
                                  ? formatReceiptLabel(item.receipt)
                                  : (item.summaryText || t('orca.peerBoard.summaryUnavailable'))}
                              </span>
                            </button>

                            <div className="mt-1 flex items-center justify-between gap-2">
                              <span
                                className="peer-board-receipt-chip tabular-nums"
                                data-tone={item.receipt.tone}
                              >
                                {renderReceiptIcon(item.receipt.tone)}
                                {formatReceiptLabel(item.receipt)}
                              </span>
                              <button
                                type="button"
                                data-testid={`orca-peer-board-open-detail-${item.id}`}
                                onClick={() => openTraceForItem(item)}
                                className="inline-flex items-center gap-0.5 text-11 font-medium text-[var(--status-info)] hover:underline"
                              >
                                {isSystem ? t('orca.peerBoard.inspectEvidence') : t('orca.peerBoard.inspectDetail')}
                                <ChevronRight size={12} aria-hidden />
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-default)] px-4 py-2 text-12 text-[var(--text-secondary)]">
                  <span className="tabular-nums" data-testid="orca-peer-board-loaded-count">
                    {t('orca.peerBoard.loadedSummary', {
                      loaded: sync.state.orderedMessageIds.length,
                      total: sync.state.totalAuthorizedCount,
                    })}
                  </span>
                  {sync.state.hasMoreHistory ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      data-testid="orca-peer-board-load-more"
                      disabled={sync.loadingMore || sync.state.loadingSnapshot}
                      onClick={() => void sync.loadMoreHistory()}
                    >
                      {sync.loadingMore ? t('orca.peerBoard.loadingMore') : t('orca.peerBoard.loadMore')}
                    </Button>
                  ) : (
                    <span className="text-11 text-[var(--text-tertiary)]" data-testid="orca-peer-board-history-end">
                      {t('orca.peerBoard.noMoreHistory')}
                    </span>
                  )}
                </div>
              </>
            ) : (
              <div className="flex min-h-0 flex-1 flex-col" data-testid="orca-peer-board-trace-panel">
                <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border-default)] px-4 py-2.5">
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    tone="quiet"
                    className="gap-1 px-2"
                    data-testid="orca-peer-board-trace-back"
                    onClick={() => setSidebarMode('flow')}
                  >
                    <ArrowLeft size={13} aria-hidden />
                    {t('orca.peerBoard.streamTitle')}
                  </Button>
                  <h3 className="text-13 font-semibold text-[var(--text-primary)]">
                    {t('orca.peerBoard.traceTitle')}
                  </h3>
                </div>

                <div
                  data-testid="orca-peer-board-detail-panel"
                  className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4"
                >
                  {sync.detailState.loading ? (
                    <div className="flex items-center gap-2 py-6 text-13 text-[var(--text-secondary)]">
                      <Spinner size={14} />
                      {t('orca.peerBoard.loadingDetail')}
                    </div>
                  ) : sync.detailState.errorMessage ? (
                    <div className="rounded-lg border border-[var(--error-border)] bg-[var(--error-bg)] p-3 text-12 text-[var(--error-fg)]">
                      {sync.detailState.errorMessage}
                    </div>
                  ) : sync.detailState.detail ? (
                    <>
                      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-3">
                        <div className="flex items-center justify-between gap-2 text-12">
                          <span className="font-semibold text-[var(--text-primary)]">
                            {displayNameOf(sync.detailState.detail.message.senderSessionId)} →{' '}
                            {displayNameOf(sync.detailState.detail.message.recipientSessionId)}
                          </span>
                          <time className="text-11 text-[var(--text-tertiary)] tabular-nums">
                            {formatBoardClock(sync.detailState.detail.message.createdAt)}
                          </time>
                        </div>
                        <div className="mt-1 font-mono text-11 text-[var(--text-tertiary)]">
                          {sync.detailState.detail.message.id}
                        </div>
                        {isInvalidatedBoardStatus(sync.detailState.detail.message.deliveryStatus) ? (
                          <p
                            data-testid="orca-peer-board-detail-invalidated"
                            className="mt-2 rounded-lg bg-[var(--surface-chip)] px-2.5 py-2 text-12 text-[var(--text-secondary)]"
                          >
                            {t('orca.peerBoard.detailInvalidated')}
                          </p>
                        ) : (
                          <p
                            data-testid="orca-peer-board-detail-body"
                            className="mt-2 whitespace-pre-wrap break-words text-13 text-[var(--text-primary)]"
                          >
                            {sync.detailState.detail.message.body}
                          </p>
                        )}
                      </div>

                      {sync.detailState.detail.adoptedMessages.length > 0 && (
                        <div className="space-y-1.5" data-testid="orca-peer-board-detail-adopted">
                          <h4 className="text-12 font-semibold text-[var(--text-secondary)]">
                            {t('orca.peerBoard.detail.adoptedTitle')}
                          </h4>
                          {sync.detailState.detail.adoptedMessages.map((adopted) => (
                            <button
                              key={adopted.id}
                              type="button"
                              onClick={() => void sync.loadMessageDetail(adopted.id)}
                              className="block w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface)] p-2.5 text-left hover:bg-[var(--surface-hover-soft)]"
                            >
                              <div className="flex items-center justify-between gap-2 text-12">
                                <span className="font-medium text-[var(--text-primary)]">
                                  {displayNameOf(adopted.senderSessionId)} → {displayNameOf(adopted.recipientSessionId)}
                                </span>
                                <span className="font-mono text-11 text-[var(--text-tertiary)]">{adopted.id}</span>
                              </div>
                              <p className="mt-1 line-clamp-2 text-12 text-[var(--text-secondary)]">
                                {isInvalidatedBoardStatus(adopted.deliveryStatus)
                                  ? t('orca.peerBoard.detailInvalidated')
                                  : adopted.summary}
                              </p>
                            </button>
                          ))}
                        </div>
                      )}

                      {focusedPendingReview && focusedPendingReview.pendingCorrections.length > 0 && (
                        <div
                          className="space-y-2 rounded-xl border border-[var(--warning-fg)] bg-[var(--warning-bg-soft)] p-3"
                          data-testid="orca-peer-board-unaddressed-panel"
                        >
                          <div className="flex items-center gap-1.5 text-12 font-semibold text-[var(--warning-fg)]">
                            <BellRing size={13} aria-hidden />
                            {t('orca.peerBoard.detail.unaddressedTitle', {
                              count: focusedPendingReview.pendingCorrections.length,
                            })}
                          </div>
                          {focusedPendingReview.pendingCorrections.map((corr) => {
                            const pair = focusedPendingReview.receiptsByCorrectionId[corr.id];
                            const leadNotice = itemById[`notice:${focusedPendingReview.report.id}:${corr.id}:lead`];
                            const reporterNotice = itemById[`notice:${focusedPendingReview.report.id}:${corr.id}:reporter`];
                            return (
                              <div
                                key={corr.id}
                                data-testid={`orca-peer-board-unaddressed-corr-${corr.id}`}
                                className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-2.5"
                              >
                                <div className="flex items-center justify-between gap-2 text-12">
                                  <span className="font-medium text-[var(--text-primary)]">
                                    {displayNameOf(corr.senderSessionId)} → {displayNameOf(corr.recipientSessionId)}
                                  </span>
                                  <span className="font-mono text-11 text-[var(--text-tertiary)]">{corr.id}</span>
                                </div>
                                <p className="mt-1 text-12 text-[var(--text-secondary)]">
                                  {isInvalidatedBoardStatus(corr.deliveryStatus)
                                    ? t('orca.peerBoard.detailInvalidated')
                                    : corr.summary}
                                </p>
                                <div className="mt-2 flex flex-col gap-1.5">
                                  <div
                                    data-testid={`orca-peer-board-receipt-lead-${corr.id}`}
                                    className="flex items-center justify-between gap-2 text-11"
                                  >
                                    <span className="font-medium text-[var(--text-primary)]">
                                      {displayNameOf(pair?.lead?.targetSessionId || leadSessionId)}
                                    </span>
                                    <span
                                      className="peer-board-receipt-chip tabular-nums"
                                      data-tone={leadNotice?.receipt.tone ?? 'triggered'}
                                    >
                                      {leadNotice
                                        ? formatReceiptLabel(leadNotice.receipt)
                                        : t('orca.peerBoard.receipt.triggered')}
                                    </span>
                                  </div>
                                  <div
                                    data-testid={`orca-peer-board-receipt-reporter-${corr.id}`}
                                    className="flex items-center justify-between gap-2 text-11"
                                  >
                                    <span className="font-medium text-[var(--text-primary)]">
                                      {displayNameOf(
                                        pair?.reporter?.targetSessionId || focusedPendingReview.report.senderSessionId,
                                      )}{' '}
                                      <span className="text-[var(--text-tertiary)]">
                                        ({t('orca.peerBoard.originalReporter')})
                                      </span>
                                    </span>
                                    <span
                                      className="peer-board-receipt-chip tabular-nums"
                                      data-tone={reporterNotice?.receipt.tone ?? 'triggered'}
                                    >
                                      {reporterNotice
                                        ? formatReceiptLabel(reporterNotice.receipt)
                                        : t('orca.peerBoard.receipt.triggered')}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            );
                          })}
                          <p className="text-11 text-[var(--text-secondary)]">
                            {t('orca.peerBoard.detail.independentDeliveryNote')}
                          </p>
                        </div>
                      )}

                      {sync.detailState.detail.corrections.length > 0 && (
                        <div className="space-y-1.5" data-testid="orca-peer-board-detail-corrections">
                          <h4 className="text-12 font-semibold text-[var(--text-secondary)]">
                            {t('orca.peerBoard.detail.correctionsTitle')}
                          </h4>
                          {sync.detailState.detail.corrections.map((corr) => (
                            <button
                              key={corr.id}
                              type="button"
                              onClick={() => void sync.loadMessageDetail(corr.id)}
                              className="block w-full rounded-lg border border-[var(--border-default)] bg-[var(--surface)] p-2.5 text-left hover:bg-[var(--surface-hover-soft)]"
                            >
                              <div className="flex items-center justify-between gap-2 text-12">
                                <span className="font-medium text-[var(--text-primary)]">
                                  {displayNameOf(corr.senderSessionId)} → {displayNameOf(corr.recipientSessionId)}
                                </span>
                                <span className="font-mono text-11 text-[var(--text-tertiary)]">{corr.id}</span>
                              </div>
                              <p className="mt-1 line-clamp-2 text-12 text-[var(--text-secondary)]">
                                {isInvalidatedBoardStatus(corr.deliveryStatus)
                                  ? t('orca.peerBoard.detailInvalidated')
                                  : corr.summary}
                              </p>
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="py-6 text-center text-12 text-[var(--text-secondary)]">
                      {t('orca.peerBoard.detailEmpty')}
                    </p>
                  )}
                </div>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
