import {
  Activity,
  ArrowLeft,
  ArrowRight,
  BellRing,
  Bot,
  ChevronRight,
  CircleCheck,
  CircleHelp,
  FileCheck,
  Flag,
  ListOrdered,
  PauseCircle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  X,
  XCircle,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type {
  OrcaBoardCallerRole,
  OrcaBoardChannelKind,
  OrcaBoardMessageSummary,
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
  buildReviewBellHints,
  classifyCorrectionBoardStatus,
  computePeerBoardFlowLayout,
  computePeerBoardMapLayout,
  computePeerBoardRecipientQueue,
  getOpenPendingReviews,
  isInvalidatedBoardStatus,
  isUndeliveredTone,
  resolveAmbientReviewPairs,
  resolveReviewPairsForItem,
  SYSTEM_REVIEW_SENDER_ID,
  type PeerBoardMemberInfo,
  type PeerBoardPoint,
  type PeerBoardReceiptPresentation,
  type PeerBoardReviewPair,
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
  settingsLoading?: boolean;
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
type ActorRoleState = 'idle' | 'sender' | 'receiver' | 'recorded' | 'alerted' | 'unknown' | 'undelivered';

interface CanvasBellBadge {
  key: string;
  pairKey: string;
  sessionId: string;
  itemId: string;
  reportMessageId: string;
  correctionMessageId: string;
  role: 'lead' | 'reporter';
  receipt: PeerBoardReceiptPresentation;
  ambient: boolean;
  active: boolean;
}

function formatBoardClock(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '--:--:--';
  const d = new Date(epochMs);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function truncateBezierConnector(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  ratio: number,
): { path: string; endPoint: PeerBoardPoint } {
  const t = Math.max(0.25, Math.min(1, ratio));
  const c1x = x1 + (x2 - x1) * 0.55;
  const c1y = y1;
  const c2x = x1 + (x2 - x1) * 0.45;
  const c2y = y2;
  if (t >= 0.999) {
    return {
      path: buildBezierConnector(x1, y1, x2, y2),
      endPoint: { x: x2, y: y2 },
    };
  }
  const lerp = (a: number, b: number) => a + (b - a) * t;
  const q0x = lerp(x1, c1x);
  const q0y = lerp(y1, c1y);
  const q1x = lerp(c1x, c2x);
  const q1y = lerp(c1y, c2y);
  const q2x = lerp(c2x, x2);
  const q2y = lerp(c2y, y2);
  const r0x = lerp(q0x, q1x);
  const r0y = lerp(q0y, q1y);
  const r1x = lerp(q1x, q2x);
  const r1y = lerp(q1y, q2y);
  const sx = lerp(r0x, r1x);
  const sy = lerp(r0y, r1y);
  return {
    path: `M${x1.toFixed(1)} ${y1.toFixed(1)} C${q0x.toFixed(1)} ${q0y.toFixed(1)} ${r0x.toFixed(1)} ${r0y.toFixed(1)} ${sx.toFixed(1)} ${sy.toFixed(1)}`,
    endPoint: { x: sx, y: sy },
  };
}

function renderEndpointMark(kind: 'unknown' | 'blocked', point: PeerBoardPoint, testId: string) {
  if (kind === 'unknown') {
    return (
      <g
        key={testId}
        className="peer-board-edge-unknown-mark"
        data-testid={testId}
        transform={`translate(${point.x.toFixed(1)} ${point.y.toFixed(1)})`}
      >
        <circle r="10" className="peer-board-edge-endpoint-unknown" />
        <path
          d="M-2.6 -2.8a2.7 2.7 0 0 1 5.2 0.8c0 1.6-2.2 2-2.2 3.3"
          fill="none"
          stroke="var(--warning-fg)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle cx="0.4" cy="4.4" r="1" fill="var(--warning-fg)" />
      </g>
    );
  }
  return (
    <g
      key={testId}
      className="peer-board-edge-blocked-mark"
      data-testid={testId}
      transform={`translate(${point.x.toFixed(1)} ${point.y.toFixed(1)})`}
    >
      <circle r="9" className="peer-board-edge-endpoint-blocked" />
      <path
        d="M-3.5 -3.5L3.5 3.5M-3.5 3.5L3.5 -3.5"
        stroke="var(--error-fg)"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
    </g>
  );
}

export function OrcaPeerBoardView({
  open,
  enabled,
  settingsLoading = false,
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
  const [detailBackStack, setDetailBackStack] = useState<string[]>([]);
  const [followLatest, setFollowLatest] = useState(true);
  const [focusedItemId, setFocusedItemId] = useState<string | null>(null);
  const [replayNonce, setReplayNonce] = useState(0);
  const [queuePopoverSessionId, setQueuePopoverSessionId] = useState<string | null>(null);
  const [streamScrollTop, setStreamScrollTop] = useState(0);
  const [streamViewportHeight, setStreamViewportHeight] = useState(540);
  const streamScrollRef = useRef<HTMLDivElement | null>(null);

  const sync = useOrcaPeerBoardSync({
    open,
    enabled,
    settingsLoading,
    accountScopeId,
    teamId,
    callerSessionId,
    callerRole,
    channelKind,
  });

  const scopedPendingReviews = useMemo(
    () => (sync.state.cursor === null || channelKind === 'peer' ? [] : sync.pendingReviews),
    [channelKind, sync.pendingReviews, sync.state.cursor],
  );

  const openPendingReviews = useMemo(
    () => getOpenPendingReviews(scopedPendingReviews),
    [scopedPendingReviews],
  );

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
    for (const review of scopedPendingReviews) {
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
  }, [scopedPendingReviews, sync.state.links, sync.state.messagesById, sync.state.orderedMessageIds]);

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
        pendingReviews: scopedPendingReviews,
        leadSessionId,
        filter: streamFilter,
      }),
    [leadSessionId, scopedPendingReviews, streamFilter, sync.state],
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
  const flowAnimKey = `${viewMode}:${effectiveFocusedId ?? 'none'}:${replayNonce}`;

  useEffect(() => {
    setQueuePopoverSessionId(null);
    setSidebarMode('flow');
    setDetailBackStack([]);
    setFocusedItemId(null);
    setFollowLatest(true);
    setStreamScrollTop(0);
    sync.clearMessageDetail();
    if (streamScrollRef.current) streamScrollRef.current.scrollTop = 0;
  }, [channelKind, sync.clearMessageDetail, teamId]);

  useEffect(() => {
    setSidebarMode('flow');
    setDetailBackStack([]);
    setQueuePopoverSessionId(null);
  }, [sync.state.snapshotLoadToken]);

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

  const closeTraceToFlow = useCallback(() => {
    setSidebarMode('flow');
    setDetailBackStack([]);
    sync.clearMessageDetail();
  }, [sync.clearMessageDetail]);

  const openDetailById = useCallback(
    (messageId: string, pushCurrentToBackStack: boolean) => {
      const prevId = sync.detailState.messageId;
      if (pushCurrentToBackStack && prevId && prevId !== messageId) {
        setDetailBackStack((prev) => [...prev, prevId]);
      } else if (!pushCurrentToBackStack) {
        setDetailBackStack([]);
      }
      if (itemById[messageId]) {
        setFocusedItemId(messageId);
      }
      setFollowLatest(false);
      setQueuePopoverSessionId(null);
      setSidebarMode('trace');
      void sync.loadMessageDetail(messageId);
    },
    [itemById, sync.detailState.messageId, sync.loadMessageDetail],
  );

  const openTraceForItem = useCallback(
    (item: PeerBoardTimelineItem) => {
      setFocusedItemId(item.id);
      setFollowLatest(false);
      setQueuePopoverSessionId(null);
      setDetailBackStack([]);
      setSidebarMode('trace');
      const targetMessageId = item.kind === 'message' ? item.id : item.reportMessageId;
      void sync.loadMessageDetail(targetMessageId);
    },
    [sync.loadMessageDetail],
  );

  const handleTraceBack = useCallback(() => {
    if (detailBackStack.length > 0) {
      const previousId = detailBackStack[detailBackStack.length - 1]!;
      setDetailBackStack((prev) => prev.slice(0, -1));
      if (itemById[previousId]) {
        setFocusedItemId(previousId);
      }
      setFollowLatest(false);
      void sync.loadMessageDetail(previousId);
      return;
    }
    closeTraceToFlow();
  }, [closeTraceToFlow, detailBackStack, itemById, sync.loadMessageDetail]);

  const focusItem = useCallback(
    (itemId: string) => {
      setFocusedItemId(itemId);
      setFollowLatest(false);
      setQueuePopoverSessionId(null);
      if (sidebarMode === 'trace') {
        closeTraceToFlow();
      }
    },
    [closeTraceToFlow, sidebarMode],
  );

  useEffect(() => {
    if (!onEscapeInterceptorChange) return undefined;
    const handler = (): boolean => {
      if (queuePopoverSessionId !== null) {
        setQueuePopoverSessionId(null);
        return true;
      }
      if (sidebarMode === 'trace') {
        handleTraceBack();
        return true;
      }
      onBack();
      return true;
    };
    onEscapeInterceptorChange(handler);
    return () => onEscapeInterceptorChange(null);
  }, [handleTraceBack, onBack, onEscapeInterceptorChange, queuePopoverSessionId, sidebarMode]);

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
      if (sidebarMode === 'trace') {
        openTraceForItem(nextItem);
      } else {
        focusItem(nextItem.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [effectiveFocusedId, focusItem, open, openTraceForItem, sidebarMode, timelineItems]);

  const formatReceiptLabel = useCallback(
    (receipt: PeerBoardReceiptPresentation): string => {
      switch (receipt.tone) {
        case 'accepted':
          return t('orca.peerBoard.receipt.accepted');
        case 'recorded':
          return t('orca.peerBoard.receipt.recorded');
        case 'active':
          return t('orca.peerBoard.receipt.active');
        case 'queued':
          if (receipt.paused && receipt.held) {
            return receipt.queuePosition !== null
              ? t('orca.peerBoard.receipt.queuedPausedHeldPos', { position: receipt.queuePosition })
              : t('orca.peerBoard.receipt.queuedPausedHeld');
          }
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
    if (tone === 'recorded') return <FileCheck size={12} aria-hidden />;
    if (tone === 'queued' || tone === 'active') return <ListOrdered size={12} aria-hidden />;
    if (tone === 'triggered') return <BellRing size={12} aria-hidden />;
    if (tone === 'unknown') return <CircleHelp size={12} aria-hidden />;
    if (isUndeliveredTone(tone)) return <XCircle size={12} aria-hidden />;
    return <Activity size={12} aria-hidden />;
  };

  const focusedReviewPairs = useMemo(
    () =>
      resolveReviewPairsForItem({
        focusedItem: effectiveFocusedItem,
        state: sync.state,
        pendingReviews: scopedPendingReviews,
        leadSessionId,
      }),
    [effectiveFocusedItem, leadSessionId, scopedPendingReviews, sync.state],
  );

  const ambientReviewPairs = useMemo(
    () =>
      focusedReviewPairs.length === 0
        ? resolveAmbientReviewPairs({
            state: sync.state,
            pendingReviews: scopedPendingReviews,
            leadSessionId,
          })
        : [],
    [focusedReviewPairs.length, leadSessionId, scopedPendingReviews, sync.state],
  );

  const activeCanvasPairs = focusedReviewPairs.length > 0 ? focusedReviewPairs : ambientReviewPairs;
  const canvasPairsAreAmbient = focusedReviewPairs.length === 0;

  const mapLayout = useMemo(
    () =>
      computePeerBoardMapLayout({
        members,
        links: sync.state.links,
        items: timelineItems,
        focusedItem: effectiveFocusedItem,
        state: sync.state,
        pendingReviews: scopedPendingReviews,
      }),
    [effectiveFocusedItem, members, scopedPendingReviews, sync.state, timelineItems],
  );

  const recipientQueueSnapshot = useMemo(
    () =>
      queuePopoverSessionId
        ? computePeerBoardRecipientQueue({
            sessionId: queuePopoverSessionId,
            state: sync.state,
            pendingReviews: scopedPendingReviews,
          })
        : null,
    [queuePopoverSessionId, scopedPendingReviews, sync.state],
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
    const { tone, errorCode } = effectiveFocusedItem.receipt;
    if (tone === 'blocked') return t('orca.peerBoard.hub.disconnected');
    if (tone === 'cancelled') return t('orca.peerBoard.hub.cancelled');
    if (tone === 'merged') return t('orca.peerBoard.hub.merged');
    if (tone === 'rejected') {
      return errorCode === 'DELIVERY_REMOVED'
        ? t('orca.peerBoard.hub.removed')
        : t('orca.peerBoard.hub.rejected');
    }
    if (tone === 'skipped') return t('orca.peerBoard.hub.skippedInactive');
    if (tone === 'unknown') return t('orca.peerBoard.hub.unknown');
    if (effectiveFocusedItem.message.channelKind === 'lead_report') {
      if (effectiveFocusedItem.unaddressedCorrectionCount > 0) {
        return t('orca.peerBoard.hub.reportNeedsReview', {
          count: effectiveFocusedItem.unaddressedCorrectionCount,
        });
      }
      if (effectiveFocusedItem.pendingReview?.resolvedByReportId) {
        return t('orca.peerBoard.hub.reviewResolved');
      }
      return tone === 'recorded'
        ? t('orca.peerBoard.hub.directReportRecorded')
        : t('orca.peerBoard.hub.directReport');
    }
    if (
      effectiveFocusedItem.message.messageKind === 'correction'
      || effectiveFocusedItem.message.correctsMessageId !== null
    ) {
      const classification = classifyCorrectionBoardStatus({
        correctionId: effectiveFocusedItem.id,
        state: sync.state,
        pendingReviews: scopedPendingReviews,
      });
      if (classification.status === 'pending_review') {
        return t('orca.peerBoard.hub.correctionNeedsReview');
      }
      if (classification.status === 'partially_adopted') {
        return t('orca.peerBoard.hub.correctionPartiallyAdopted');
      }
      if (classification.status === 'adopted') {
        return t('orca.peerBoard.hub.correctionAdopted');
      }
      if (classification.status === 'superseded') {
        return t('orca.peerBoard.hub.correctionSuperseded');
      }
      return t('orca.peerBoard.hub.correctionUnreferenced');
    }
    return t('orca.peerBoard.legend.peerMessage');
  }, [effectiveFocusedItem, scopedPendingReviews, sync.state, t]);

  const sessionsWithQueuedEvidence = useMemo(() => {
    const set = new Set<string>();
    for (const msg of Object.values(sync.state.messagesById)) {
      if (msg.deliveryStatus === 'queued') set.add(msg.recipientSessionId);
    }
    for (const msg of Object.values(sync.state.pendingOutOfWindowById)) {
      if (msg.deliveryStatus === 'queued') set.add(msg.recipientSessionId);
    }
    for (const item of timelineItems) {
      if (item.kind === 'review_notice' && item.receipt.tone === 'queued') {
        set.add(item.recipientSessionId);
      }
    }
    return set;
  }, [sync.state.messagesById, sync.state.pendingOutOfWindowById, timelineItems]);

  const primaryFocusedPair = focusedReviewPairs[0] ?? null;

  const focusedLeadReceipt: PeerBoardReceiptPresentation | null = useMemo(() => {
    if (!effectiveFocusedItem || effectiveFocusedItem.kind !== 'review_notice') return null;
    if (primaryFocusedPair) return primaryFocusedPair.leadStatus.receipt;
    if (effectiveFocusedItem.recipientRole === 'lead') return effectiveFocusedItem.receipt;
    return effectiveFocusedItem.otherReceipt?.receipt ?? {
      tone: 'triggered',
      queuePosition: null,
      held: false,
      paused: false,
      errorCode: null,
    };
  }, [effectiveFocusedItem, primaryFocusedPair]);

  const focusedLeadSessionId: string | null = useMemo(() => {
    if (!effectiveFocusedItem || effectiveFocusedItem.kind !== 'review_notice') return null;
    if (primaryFocusedPair) return primaryFocusedPair.leadSessionId;
    if (effectiveFocusedItem.recipientRole === 'lead') return effectiveFocusedItem.recipientSessionId;
    return effectiveFocusedItem.otherRecipientSessionId || leadSessionId;
  }, [effectiveFocusedItem, leadSessionId, primaryFocusedPair]);

  const roleStateOf = useCallback(
    (sessionId: string): ActorRoleState => {
      if (!effectiveFocusedItem) return 'idle';
      if (effectiveFocusedItem.kind === 'review_notice') {
        if (focusedLeadSessionId && sessionId === focusedLeadSessionId && focusedLeadReceipt) {
          if (isUndeliveredTone(focusedLeadReceipt.tone)) return 'undelivered';
          if (focusedLeadReceipt.tone === 'unknown') return 'unknown';
          return 'alerted';
        }
        return 'idle';
      }
      if (effectiveFocusedItem.senderSessionId === sessionId) return 'sender';
      if (effectiveFocusedItem.recipientSessionId === sessionId) {
        if (isUndeliveredTone(effectiveFocusedItem.receipt.tone)) return 'undelivered';
        if (effectiveFocusedItem.receipt.tone === 'unknown') return 'unknown';
        if (effectiveFocusedItem.receipt.tone === 'recorded') return 'recorded';
        return 'receiver';
      }
      return 'idle';
    },
    [effectiveFocusedItem, focusedLeadReceipt, focusedLeadSessionId],
  );

  const canvasBellGroups = useMemo(() => {
    const badges: CanvasBellBadge[] = [];
    const seen = new Set<string>();
    const addBadge = (
      pair: PeerBoardReviewPair,
      role: 'lead' | 'reporter',
      ambient: boolean,
    ) => {
      const status = role === 'lead' ? pair.leadStatus : pair.reporterStatus;
      const itemId = `notice:${pair.reportMessageId}:${pair.correctionMessageId}:${role}`;
      const dedupeKey = `${pair.key}:${role}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);
      badges.push({
        key: dedupeKey,
        pairKey: pair.key,
        sessionId: status.targetSessionId,
        itemId,
        reportMessageId: pair.reportMessageId,
        correctionMessageId: pair.correctionMessageId,
        role,
        receipt: status.receipt,
        ambient,
        active: effectiveFocusedId === itemId,
      });
    };
    for (const pair of activeCanvasPairs) {
      addBadge(pair, 'lead', canvasPairsAreAmbient);
      addBadge(pair, 'reporter', canvasPairsAreAmbient);
    }
    const roleCounts: Record<'lead' | 'reporter', number> = { lead: 0, reporter: 0 };
    for (const b of badges) roleCounts[b.role] += 1;
    const bySession = new Map<string, CanvasBellBadge[]>();
    for (const badge of badges) {
      const list = bySession.get(badge.sessionId) ?? [];
      list.push(badge);
      bySession.set(badge.sessionId, list);
    }
    return { bySession, roleCounts };
  }, [activeCanvasPairs, canvasPairsAreAmbient, effectiveFocusedId]);

  const bellHintsByPairKey = useMemo(
    () =>
      buildReviewBellHints({
        pairs: activeCanvasPairs,
        displayNameOf,
      }),
    [activeCanvasPairs, displayNameOf],
  );

  const flowLayout = useMemo(() => {
    const bellCountBySession: Record<string, number> = {};
    for (const [sessionId, bells] of canvasBellGroups.bySession.entries()) {
      bellCountBySession[sessionId] = bells.length;
    }
    return computePeerBoardFlowLayout({
      members,
      state: sync.state,
      pendingReviews: scopedPendingReviews,
      bellCountBySession,
    });
  }, [canvasBellGroups.bySession, members, scopedPendingReviews, sync.state]);

  const flowRouteContent = useMemo(() => {
    if (!effectiveFocusedItem) return { masks: null, paths: null };
    const hubCenterY = flowLayout.hubTop + Math.round(flowLayout.hubHeight / 2);
    if (effectiveFocusedItem.kind === 'review_notice') {
      const targetLeadId = focusedLeadSessionId || leadSessionId;
      const leadNode = flowLayout.nodeBySessionId[targetLeadId];
      if (!leadNode) return { masks: null, paths: null };
      const leadReceipt = focusedLeadReceipt ?? effectiveFocusedItem.receipt;
      const leadBlocked = isUndeliveredTone(leadReceipt.tone);
      const leadUnknown = leadReceipt.tone === 'unknown';
      const startX = leadNode.side === 'right' ? flowLayout.hubRight : flowLayout.hubLeft;
      const startY = hubCenterY - 14;
      const truncated = truncateBezierConnector(
        startX,
        startY,
        leadNode.edgeX,
        leadNode.y,
        leadBlocked ? 0.58 : leadUnknown ? 0.78 : 1,
      );
      const maskId = `${svgPrefix}-flow-mask-alert`;
      return {
        masks:
          !reducedMotion && !leadBlocked ? (
            <mask
              id={maskId}
              maskUnits="userSpaceOnUse"
              x="0"
              y="0"
              width={flowLayout.width}
              height={flowLayout.height}
            >
              <path
                key={`sweep-alert:${flowAnimKey}`}
                d={truncated.path}
                pathLength={1}
                className="peer-board-flow-sweep"
                data-stage="alert-out"
                data-testid="orca-peer-board-flow-sweep-alert"
              />
            </mask>
          ) : null,
        paths: (
          <g key={`flow-alert:${flowAnimKey}`}>
            <path
              d={truncated.path}
              data-flow-leg="alert-out"
              data-edge-kind="alert"
              data-edge-blocked={leadBlocked ? 'true' : 'false'}
              data-edge-unknown={leadUnknown ? 'true' : 'false'}
              data-stage="alert-out"
              className={
                leadBlocked
                  ? 'peer-board-edge-blocked'
                  : 'peer-board-edge-alert peer-board-flow-edge-delayed'
              }
              markerEnd={
                leadBlocked || leadUnknown ? undefined : `url(#${svgPrefix}-arr-warn)`
              }
              mask={!reducedMotion && !leadBlocked ? `url(#${maskId})` : undefined}
            />
            {leadBlocked && renderEndpointMark('blocked', truncated.endPoint, 'orca-peer-board-flow-blocked-alert')}
            {leadUnknown && (
              <g className="peer-board-flow-arrived">
                {renderEndpointMark('unknown', truncated.endPoint, 'orca-peer-board-flow-unknown-alert')}
              </g>
            )}
          </g>
        ),
      };
    }

    const senderNode = flowLayout.nodeBySessionId[effectiveFocusedItem.senderSessionId];
    const recipientNode = flowLayout.nodeBySessionId[effectiveFocusedItem.recipientSessionId];
    if (!senderNode || !recipientNode) return { masks: null, paths: null };
    const sameSide = senderNode.side === recipientNode.side;
    const offset = sameSide ? (senderNode.y > recipientNode.y ? 16 : -16) : 0;
    const inEdgeX = senderNode.side === 'right' ? flowLayout.hubRight : flowLayout.hubLeft;
    const outEdgeX = recipientNode.side === 'right' ? flowLayout.hubRight : flowLayout.hubLeft;
    const inPath = buildBezierConnector(senderNode.edgeX, senderNode.y, inEdgeX, hubCenterY + offset);
    const undelivered = isUndeliveredTone(effectiveFocusedItem.receipt.tone);
    const unknown = effectiveFocusedItem.receipt.tone === 'unknown';
    const recorded = effectiveFocusedItem.receipt.tone === 'recorded';
    const outCurve = truncateBezierConnector(
      outEdgeX,
      hubCenterY - offset,
      recipientNode.edgeX,
      recipientNode.y,
      unknown ? 0.78 : 1,
    );
    const inMaskId = `${svgPrefix}-flow-mask-in`;
    const outMaskId = `${svgPrefix}-flow-mask-out`;
    return {
      masks: !reducedMotion ? (
        <>
          <mask
            id={inMaskId}
            maskUnits="userSpaceOnUse"
            x="0"
            y="0"
            width={flowLayout.width}
            height={flowLayout.height}
          >
            <path
              key={`sweep-in:${flowAnimKey}`}
              d={inPath}
              pathLength={1}
              className="peer-board-flow-sweep"
              data-stage="in"
              data-testid="orca-peer-board-flow-sweep-in"
            />
          </mask>
          {!undelivered && (
            <mask
              id={outMaskId}
              maskUnits="userSpaceOnUse"
              x="0"
              y="0"
              width={flowLayout.width}
              height={flowLayout.height}
            >
              <path
                key={`sweep-out:${flowAnimKey}`}
                d={outCurve.path}
                pathLength={1}
                className="peer-board-flow-sweep"
                data-stage="out"
                data-testid="orca-peer-board-flow-sweep-out"
              />
            </mask>
          )}
        </>
      ) : null,
      paths: (
        <g key={`flow-msg:${flowAnimKey}`}>
          <path
            d={inPath}
            data-flow-leg="in"
            data-edge-kind="primary"
            data-edge-blocked={undelivered ? 'true' : 'false'}
            data-edge-recorded={recorded ? 'true' : 'false'}
            className={
              undelivered
                ? 'peer-board-edge-blocked'
                : recorded
                  ? 'peer-board-edge-recorded'
                  : 'peer-board-edge-primary'
            }
            mask={!reducedMotion ? `url(#${inMaskId})` : undefined}
          />
          {!undelivered && (
            <path
              d={outCurve.path}
              data-flow-leg="out"
              data-edge-kind="primary"
              data-edge-unknown={unknown ? 'true' : 'false'}
              data-edge-recorded={recorded ? 'true' : 'false'}
              data-stage="out"
              className={
                recorded
                  ? 'peer-board-edge-recorded'
                  : 'peer-board-edge-primary peer-board-flow-edge-delayed'
              }
              markerEnd={unknown || recorded ? undefined : `url(#${svgPrefix}-arr-info)`}
              mask={!reducedMotion ? `url(#${outMaskId})` : undefined}
            />
          )}
          {!undelivered && unknown && (
            <g className="peer-board-flow-arrived">
              {renderEndpointMark('unknown', outCurve.endPoint, 'orca-peer-board-flow-unknown-msg')}
            </g>
          )}
        </g>
      ),
    };
  }, [
    effectiveFocusedItem,
    flowAnimKey,
    flowLayout,
    focusedLeadReceipt,
    focusedLeadSessionId,
    leadSessionId,
    reducedMotion,
    svgPrefix,
  ]);

  const hubInternalSvg = useMemo(() => {
    const drawStack = (stackX: number, highlightWarn: boolean, highlightErr: boolean) => (
      <g>
        <rect
          x={stackX - 28}
          y={44}
          width={56}
          height={44}
          rx={8}
          fill="var(--surface-chip)"
          stroke="var(--border-default)"
          strokeWidth="1.2"
          transform={`translate(4 4)`}
        />
        <rect
          x={stackX - 28}
          y={44}
          width={56}
          height={44}
          rx={8}
          fill="var(--surface-elevated)"
          stroke={
            highlightErr
              ? 'var(--error-fg)'
              : highlightWarn
                ? 'var(--warning-fg)'
                : 'var(--border-default)'
          }
          strokeWidth="1.4"
        />
        <line
          x1={stackX - 16}
          y1={58}
          x2={stackX + 16}
          y2={58}
          stroke="var(--text-tertiary)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <line
          x1={stackX - 16}
          y1={66}
          x2={stackX + 12}
          y2={66}
          stroke="var(--border-default)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <line
          x1={stackX - 16}
          y1={74}
          x2={stackX + 6}
          y2={74}
          stroke="var(--border-default)"
          strokeWidth="1.6"
          strokeLinecap="round"
        />
      </g>
    );

    if (!effectiveFocusedItem) {
      return (
        <svg className="h-[132px] w-full" viewBox="0 0 336 132" aria-hidden="true">
          {drawStack(168, false, false)}
        </svg>
      );
    }

    if (effectiveFocusedItem.kind === 'review_notice') {
      const targetLeadId = focusedLeadSessionId || leadSessionId;
      const leadNode = flowLayout.nodeBySessionId[targetLeadId];
      const leadSide = leadNode?.side ?? 'right';
      const leadBlocked = Boolean(focusedLeadReceipt && isUndeliveredTone(focusedLeadReceipt.tone));
      const dir = leadSide === 'right' ? 1 : -1;
      const stackX = leadSide === 'right' ? 116 : 220;
      const bellX = leadSide === 'right' ? 230 : 106;
      const exitX = leadSide === 'right' ? 336 : 0;
      const inEdgeX = leadSide === 'right' ? 0 : 336;
      return (
        <svg
          key={`hub-svg:${flowAnimKey}`}
          className="h-[132px] w-full"
          viewBox="0 0 336 132"
          aria-hidden="true"
        >
          <path
            d={`M${inEdgeX} 74 C${inEdgeX + dir * 32} 74 ${stackX - dir * 56} 68 ${stackX - dir * 32} 68`}
            className="peer-board-edge-secondary"
          />
          <path
            d={`M${stackX + dir * 32} 66 C${stackX + dir * 64} 66 ${bellX - dir * 48} 52 ${bellX - dir * 20} 52`}
            className="peer-board-hub-branch-in"
            data-immediate={leadBlocked ? 'true' : 'false'}
            data-testid="orca-peer-board-hub-branch-in"
          />
          {leadBlocked ? (
            <>
              <path
                d={`M${bellX + dir * 20} 52 L${bellX + dir * 52} 52`}
                className="peer-board-hub-stitch-blocked"
              />
              {renderEndpointMark('blocked', { x: bellX + dir * 60, y: 52 }, 'orca-peer-board-hub-blocked-mark')}
            </>
          ) : (
            <path
              d={`M${bellX + dir * 20} 52 L${exitX} 52`}
              className="peer-board-hub-branch-out"
              data-testid="orca-peer-board-hub-branch-out"
            />
          )}
          <g
            className="peer-board-hub-bell-born"
            data-immediate={leadBlocked ? 'true' : 'false'}
            data-testid="orca-peer-board-hub-bell-born"
          >
            <circle
              cx={bellX}
              cy={52}
              r={18}
              fill="var(--warning-bg-soft)"
              stroke="var(--warning-fg)"
              strokeWidth="1.5"
            />
            <path
              d={`M${bellX} 44.5a5 5 0 0 0-5 5v3.2l-1.5 2.3h13l-1.5-2.3v-3.2a5 5 0 0 0-5-5zm-2 12.5a2 2 0 0 0 4 0`}
              fill="none"
              stroke="var(--warning-fg)"
              strokeWidth="1.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </g>
          {drawStack(stackX, true, false)}
        </svg>
      );
    }

    const senderNode = flowLayout.nodeBySessionId[effectiveFocusedItem.senderSessionId];
    const recipientNode = flowLayout.nodeBySessionId[effectiveFocusedItem.recipientSessionId];
    const senderSide = senderNode?.side ?? 'left';
    const recipientSide = recipientNode?.side ?? 'right';
    const inEdgeX = senderSide === 'right' ? 336 : 0;
    const outEdgeX = recipientSide === 'right' ? 336 : 0;
    const inSign = senderSide === 'right' ? -1 : 1;
    const outSign = recipientSide === 'right' ? -1 : 1;
    const sameSide = senderSide === recipientSide;
    const off = sameSide ? (senderNode && recipientNode && senderNode.y > recipientNode.y ? 16 : -16) : 0;
    const stackX = 168;
    const undelivered = isUndeliveredTone(effectiveFocusedItem.receipt.tone);
    const recorded = effectiveFocusedItem.receipt.tone === 'recorded';
    const stopX = stackX - inSign * 64;
    const stopY = 66 + off * 0.5;
    const envX = inEdgeX + inSign * 64;
    const envY = 66 + off * 0.7;

    return (
      <svg
        key={`hub-svg:${flowAnimKey}`}
        className="h-[132px] w-full"
        viewBox="0 0 336 132"
        aria-hidden="true"
      >
        <path
          d={buildBezierConnector(
            inEdgeX,
            66 + off,
            undelivered ? stopX - inSign * 10 : stackX - inSign * 34,
            undelivered ? stopY : 66 + off * 0.35,
          )}
          className={undelivered ? 'peer-board-hub-stitch-blocked' : 'peer-board-hub-stitch-in'}
          data-testid="orca-peer-board-hub-stitch-in"
        />
        {!undelivered && (
          <>
            <g className="peer-board-hub-envelope" transform={`translate(${envX} ${envY})`}>
              <rect
                x={-11}
                y={-8}
                width={22}
                height={16}
                rx={4}
                fill="var(--surface-elevated)"
                stroke="var(--status-info)"
                strokeWidth="1.4"
              />
              <path
                d="M-9 -5L0 1.5L9 -5"
                fill="none"
                stroke="var(--status-info)"
                strokeWidth="1.3"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
            <path
              d={buildBezierConnector(
                stackX - outSign * 34,
                66 - off * 0.35,
                outEdgeX,
                66 - off,
              )}
              className={recorded ? 'peer-board-hub-stitch-recorded' : 'peer-board-hub-stitch-out'}
              data-testid="orca-peer-board-hub-stitch-out"
            />
          </>
        )}
        {undelivered && renderEndpointMark('blocked', { x: stopX, y: stopY }, 'orca-peer-board-hub-blocked-mark')}
        {drawStack(stackX, false, undelivered)}
      </svg>
    );
  }, [effectiveFocusedItem, flowAnimKey, flowLayout, focusedLeadReceipt, focusedLeadSessionId, leadSessionId]);

  const detailMessage = sync.detailState.detail?.message ?? null;
  const detailMessageId = detailMessage?.id ?? null;

  const detailReviewEntries = useMemo(() => {
    if (!detailMessageId) return [];
    const matched: Array<{
      review: OrcaBoardPendingReviewItem;
      corrections: OrcaBoardMessageSummary[];
    }> = [];
    for (const review of openPendingReviews) {
      if (review.report.id === detailMessageId) {
        matched.push({ review, corrections: review.pendingCorrections });
        continue;
      }
      const matchingCorrection = review.pendingCorrections.find((c) => c.id === detailMessageId);
      if (matchingCorrection) {
        matched.push({ review, corrections: [matchingCorrection] });
      }
    }
    return matched;
  }, [detailMessageId, openPendingReviews]);

  const loadedLocalCorrections = useMemo(() => {
    if (
      !detailMessage
      || detailMessage.channelKind === 'lead_report'
      || (sync.detailState.detail?.corrections.length ?? 0) > 0
    ) {
      return [];
    }
    return Object.values(sync.state.messagesById)
      .filter((m) => m.correctsMessageId === detailMessage.id)
      .sort((a, b) => (b.createdAt !== a.createdAt ? b.createdAt - a.createdAt : b.id.localeCompare(a.id)));
  }, [detailMessage, sync.detailState.detail?.corrections.length, sync.state.messagesById]);

  const renderQueuePopover = (positionStyle: { left: string; top: string }) => {
    if (!recipientQueueSnapshot) return null;
    const isRestored = recipientQueueSnapshot.restored === true;
    const hasHiddenAhead = recipientQueueSnapshot.entries.some(
      (entry) => entry.displayPosition > recipientQueueSnapshot.entries.length,
    );
    return (
      <div
        role="dialog"
        data-testid="orca-peer-board-queue-popover"
        data-session-id={recipientQueueSnapshot.sessionId}
        data-restored={isRestored ? 'true' : 'false'}
        aria-label={t('orca.peerBoard.queuePopoverTitle', {
          name: displayNameOf(recipientQueueSnapshot.sessionId),
        })}
        className="peer-board-queue-popover"
        style={positionStyle}
      >
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-default)] px-3 py-2">
          <div className="min-w-0">
            <div className="truncate text-13 font-semibold text-[var(--text-primary)]">
              {displayNameOf(recipientQueueSnapshot.sessionId)}
            </div>
            <div className="flex flex-wrap items-center gap-1.5 text-11 text-[var(--text-secondary)] tabular-nums">
              {isRestored ? (
                <>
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
                    · {t('orca.peerBoard.queueVisibleCountText', { count: recipientQueueSnapshot.entries.length })}
                  </span>
                </>
              ) : (
                <>
                  <span className="text-[var(--warning-fg)]">{t('orca.peerBoard.queueStateUnknown')}</span>
                  {recipientQueueSnapshot.paused && (
                    <span className="inline-flex items-center gap-0.5 text-[var(--warning-fg)]">
                      · <PauseCircle size={11} aria-hidden />
                      {t('orca.peerBoard.memberPaused')}
                    </span>
                  )}
                </>
              )}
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
              {isRestored ? t('orca.peerBoard.queueVisibleEmpty') : t('orca.peerBoard.queueNotRestored')}
            </p>
          ) : (
            <>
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
              {hasHiddenAhead && (
                <p
                  data-testid="orca-peer-board-queue-scope-note"
                  className="mt-2 border-t border-[var(--border-default)] px-2 pt-2 text-11 text-[var(--text-tertiary)]"
                >
                  {t('orca.peerBoard.queueFullOrderNote')}
                </p>
              )}
            </>
          )}
        </div>
      </div>
    );
  };

  const isDisabledError =
    !settingsLoading
    && (
      !enabled
      || sync.state.resetReason === 'feature_disabled'
      || sync.errorCode === 'FEATURE_DISABLED'
      || sync.errorCode === 'PEER_COLLAB_DISABLED'
    );
  const isUnauthorizedError =
    sync.state.resetReason === 'unauthorized'
    || sync.errorCode === 'NOT_AUTHORIZED';
  const isTeamDeletedError =
    sync.state.resetReason === 'team_deleted'
    || sync.errorCode === 'TEAM_NOT_FOUND';

  const localizedBoardErrorText = useMemo(() => {
    if (!sync.errorCode && !sync.errorMessage) return null;
    if (sync.errorCode === 'DELTA_STALLED') {
      return t('orca.peerBoard.error.deltaStalled');
    }
    if (sync.errorSource === 'reviews') {
      return t('orca.peerBoard.error.reviewsFailed');
    }
    if (sync.errorSource === 'liveQueue') {
      return t('orca.peerBoard.error.liveQueueFailed');
    }
    return t('orca.peerBoard.error.readFailed');
  }, [sync.errorCode, sync.errorMessage, sync.errorSource, t]);

  const isHubBlocked =
    effectiveFocusedItem?.kind === 'review_notice'
      ? Boolean(focusedLeadReceipt && isUndeliveredTone(focusedLeadReceipt.tone))
      : Boolean(effectiveFocusedItem && isUndeliveredTone(effectiveFocusedItem.receipt.tone));

  const canOpenFocusedTrace =
    Boolean(effectiveFocusedItem)
    && (effectiveFocusedItem?.kind === 'review_notice' || Boolean(effectiveFocusedItem?.hasTrace));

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
                'rounded-lg px-2.5 py-1 text-12 font-medium transition-colors',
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
                'rounded-lg px-2.5 py-1 text-12 font-medium transition-colors',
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
                  'rounded-lg px-2 py-1 text-12 font-medium transition-colors',
                  channelKind === kind
                    ? 'bg-[var(--surface-elevated)] text-[var(--text-primary)] shadow-sm'
                    : 'text-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                )}
              >
                {label}
              </button>
            ))}
          </div>

          {viewMode === 'center' && effectiveFocusedItem && !reducedMotion && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              tone="quiet"
              className="gap-1"
              data-testid="orca-peer-board-replay"
              onClick={() => setReplayNonce((prev) => prev + 1)}
            >
              <RotateCcw size={13} aria-hidden />
              {t('orca.peerBoard.replayPath')}
            </Button>
          )}

          <button
            type="button"
            data-testid="orca-peer-board-follow-toggle"
            aria-pressed={followLatest}
            onClick={() => {
              const nextFollow = !followLatest;
              setFollowLatest(nextFollow);
              if (nextFollow) {
                if (timelineItems[0]) setFocusedItemId(timelineItems[0].id);
                if (sidebarMode === 'trace') closeTraceToFlow();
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
              {channelKind !== 'peer' && sync.reviewsErrorMessage ? (
                <span
                  data-testid="orca-peer-board-reviews-error-badge"
                  className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--error-border)] bg-[var(--error-bg)] px-2.5 py-0.5 text-11 font-medium text-[var(--error-fg)]"
                >
                  <ShieldAlert size={12} aria-hidden />
                  {t('orca.peerBoard.reviewsUnavailable')}
                </span>
              ) : openPendingReviews.length > 0 && (
                <span
                  data-testid="orca-peer-board-pending-reviews-badge"
                  data-open-count={String(openPendingReviews.length)}
                  className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[var(--warning-bg-soft)] px-2.5 py-0.5 text-11 font-medium text-[var(--warning-fg)] tabular-nums"
                >
                  <BellRing size={12} aria-hidden />
                  {t('orca.peerBoard.pendingReviewsBadge', { count: openPendingReviews.length })}
                </span>
              )}
            </div>

            {localizedBoardErrorText && (
              <div
                role="alert"
                data-testid="orca-peer-board-error-bar"
                data-error-code={sync.errorCode ?? ''}
                data-error-source={sync.errorSource ?? ''}
                className="mx-4 mb-2 flex items-center justify-between gap-2 rounded-lg border border-[var(--error-border)] bg-[var(--error-bg)] px-3 py-1.5 text-12 text-[var(--error-fg)]"
              >
                <span className="truncate">{localizedBoardErrorText}</span>
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  tone="quiet"
                  data-testid="orca-peer-board-error-retry"
                  onClick={() => void sync.reload()}
                >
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
                      const cls = edge.blocked
                        ? 'peer-board-edge-blocked'
                        : edge.recorded
                          ? 'peer-board-edge-recorded'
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
                        edge.unknown
                        || edge.blocked
                        || edge.recorded
                        || edge.kind === 'history'
                        || edge.kind === 'link'
                        || edge.kind === 'secondary'
                          ? undefined
                          : edge.kind === 'alert'
                            ? `url(#${svgPrefix}-arr-warn)`
                            : `url(#${svgPrefix}-arr-info)`;
                      return (
                        <g key={edge.id}>
                          <path
                            d={edge.path}
                            className={cls}
                            data-edge-kind={edge.kind}
                            data-edge-blocked={edge.blocked ? 'true' : 'false'}
                            data-edge-unknown={edge.unknown ? 'true' : 'false'}
                            data-edge-recorded={edge.recorded ? 'true' : 'false'}
                            data-to-session={edge.toSessionId}
                            markerEnd={marker}
                          />
                          {edge.unknown
                            && edge.endPoint
                            && renderEndpointMark('unknown', edge.endPoint, `orca-peer-board-map-unknown-${edge.id}`)}
                          {edge.blocked
                            && edge.endPoint
                            && renderEndpointMark('blocked', edge.endPoint, `orca-peer-board-map-blocked-${edge.id}`)}
                        </g>
                      );
                    })}
                  </svg>

                  {mapLayout.nodes.map((node) => {
                    const roleState = roleStateOf(node.member.sessionId);
                    const isOpen = queuePopoverSessionId === node.member.sessionId;
                    const paused = Boolean(sync.state.liveQueue?.queuePausedBySession[node.member.sessionId]);
                    const nodeSubtitle = paused
                      ? t('orca.peerBoard.memberPaused')
                      : node.restored === false && !node.busy && sessionsWithQueuedEvidence.has(node.member.sessionId)
                        ? t('orca.peerBoard.queueRestoringShort')
                        : node.member.computerName;
                    return (
                      <button
                        key={node.member.sessionId}
                        type="button"
                        data-testid={`orca-peer-board-node-${node.member.sessionId}`}
                        data-busy={node.busy ? 'true' : 'false'}
                        data-paused={paused ? 'true' : 'false'}
                        data-restored={node.restored === null ? 'unknown' : node.restored ? 'true' : 'false'}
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
                          {nodeSubtitle}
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

                  {[...canvasBellGroups.bySession.entries()].map(([sessionId, bells]) => {
                    const node = mapLayout.nodeBySessionId[sessionId];
                    if (!node || bells.length === 0) return null;
                    return (
                      <div
                        key={`map-bells:${sessionId}`}
                        className="peer-board-bell-stack"
                        data-testid={`orca-peer-board-bell-stack-${sessionId}`}
                        style={{ left: `${node.x}px`, top: `${node.y + 48}px` }}
                      >
                        {bells.map((bell) => {
                          const multiForRole = canvasBellGroups.roleCounts[bell.role] > 1;
                          const roleLabel =
                            bell.role === 'reporter'
                              ? t('orca.peerBoard.originalReporterShort')
                              : t('orca.peerBoard.reviewTriggerLabel');
                          const label = formatReceiptLabel(bell.receipt);
                          const hint = bellHintsByPairKey[bell.pairKey] ?? '';
                          const visibleText = multiForRole && hint ? `${label} · ${hint}` : label;
                          const fullTitle = multiForRole && hint
                            ? `${roleLabel} · ${label} · ${hint}`
                            : `${roleLabel} · ${label}`;
                          return (
                            <button
                              key={bell.key}
                              type="button"
                              data-testid={
                                multiForRole
                                  ? `orca-peer-board-bell-${bell.role}-${bell.reportMessageId}-${bell.correctionMessageId}`
                                  : `orca-peer-board-bell-${bell.role}`
                              }
                              data-bell-role={bell.role}
                              data-report-id={bell.reportMessageId}
                              data-correction-id={bell.correctionMessageId}
                              data-ambient={bell.ambient ? 'true' : 'false'}
                              data-active={bell.active ? 'true' : 'false'}
                              data-tone={bell.receipt.tone}
                              title={fullTitle}
                              aria-label={fullTitle}
                              className="peer-board-bell-pill"
                              onClick={() => {
                                const target = itemById[bell.itemId];
                                if (target) openTraceForItem(target);
                                else openDetailById(bell.reportMessageId, false);
                              }}
                            >
                              <BellRing size={11} className="shrink-0" aria-hidden />
                              <span className="truncate">{visibleText}</span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}

                  {effectiveFocusedItem?.kind === 'message'
                    && isUndeliveredTone(effectiveFocusedItem.receipt.tone)
                    && mapLayout.nodeBySessionId[effectiveFocusedItem.recipientSessionId] && (
                      <span
                        data-testid="orca-peer-board-map-undelivered-pill"
                        data-tone={effectiveFocusedItem.receipt.tone}
                        className="peer-board-undelivered-pill"
                        style={{
                          left: `${mapLayout.nodeBySessionId[effectiveFocusedItem.recipientSessionId]!.x}px`,
                          top: `${
                            canvasBellGroups.bySession.has(effectiveFocusedItem.recipientSessionId)
                              ? Math.max(8, mapLayout.nodeBySessionId[effectiveFocusedItem.recipientSessionId]!.y - 68)
                              : mapLayout.nodeBySessionId[effectiveFocusedItem.recipientSessionId]!.y + 48
                          }px`,
                        }}
                      >
                        <XCircle size={11} aria-hidden />
                        {formatReceiptLabel(effectiveFocusedItem.receipt)}
                      </span>
                    )}

                  {recipientQueueSnapshot
                    && mapLayout.nodeBySessionId[recipientQueueSnapshot.sessionId]
                    && renderQueuePopover({
                      left: `${Math.max(16, Math.min(mapLayout.width - 308, mapLayout.nodeBySessionId[recipientQueueSnapshot.sessionId]!.x - 146))}px`,
                      top: `${Math.max(16, Math.min(mapLayout.height - 260, mapLayout.nodeBySessionId[recipientQueueSnapshot.sessionId]!.y + 52))}px`,
                    })}
                </div>
              ) : (
                <div
                  className="relative mx-auto"
                  data-testid="orca-peer-board-flow-stage"
                  data-anim-key={flowAnimKey}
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
                      {flowRouteContent.masks}
                    </defs>
                    {flowRouteContent.paths}
                  </svg>

                  <div
                    className="peer-board-hub-card"
                    data-testid="orca-peer-board-hub-card"
                    data-alert={effectiveFocusedItem?.kind === 'review_notice' ? 'true' : 'false'}
                    data-blocked={isHubBlocked ? 'true' : 'false'}
                    style={{
                      left: `${flowLayout.hubLeft}px`,
                      top: `${flowLayout.hubTop}px`,
                      width: `${flowLayout.hubRight - flowLayout.hubLeft}px`,
                      height: `${flowLayout.hubHeight}px`,
                    }}
                  >
                    <span className="text-12 font-semibold text-[var(--text-primary)]">
                      {t('orca.peerBoard.hubTitle')}
                    </span>
                    {hubInternalSvg}
                    <div className="px-3">
                      {effectiveFocusedItem && canOpenFocusedTrace ? (
                        <button
                          type="button"
                          data-testid="orca-peer-board-hub-trace"
                          onClick={() => openTraceForItem(effectiveFocusedItem)}
                          className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-chip)] px-3 py-1 text-12 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover)]"
                        >
                          <span>{hubReasonText}</span>
                          <ChevronRight size={13} aria-hidden />
                        </button>
                      ) : (
                        <span
                          data-testid="orca-peer-board-hub-caption"
                          className="text-12 font-medium text-[var(--text-secondary)]"
                        >
                          {hubReasonText}
                        </span>
                      )}
                    </div>
                  </div>

                  {flowLayout.nodes.map((node) => {
                    const roleState = roleStateOf(node.member.sessionId);
                    const isOpen = queuePopoverSessionId === node.member.sessionId;
                    const paused = Boolean(sync.state.liveQueue?.queuePausedBySession[node.member.sessionId]);
                    const isLeadAlertTarget =
                      effectiveFocusedItem?.kind === 'review_notice'
                      && focusedLeadSessionId === node.member.sessionId;
                    const arrivedReceipt = isLeadAlertTarget
                      ? (focusedLeadReceipt ?? effectiveFocusedItem.receipt)
                      : effectiveFocusedItem?.kind === 'message'
                        && effectiveFocusedItem.recipientSessionId === node.member.sessionId
                        ? effectiveFocusedItem.receipt
                        : null;
                    const deliveryKind = effectiveFocusedItem?.kind === 'review_notice' ? 'notice' : 'message';
                    const showLandOverlay =
                      roleState === 'receiver'
                      || roleState === 'recorded'
                      || roleState === 'alerted'
                      || roleState === 'unknown';
                    const idleSubtitle = paused
                      ? t('orca.peerBoard.memberPaused')
                      : node.restored === false && !node.busy && sessionsWithQueuedEvidence.has(node.member.sessionId)
                        ? t('orca.peerBoard.queueRestoringShort')
                        : node.member.computerName;
                    return (
                      <button
                        key={node.member.sessionId}
                        type="button"
                        data-testid={`orca-peer-board-flow-node-${node.member.sessionId}`}
                        data-side={node.side}
                        data-busy={node.busy ? 'true' : 'false'}
                        data-paused={paused ? 'true' : 'false'}
                        data-restored={node.restored === null ? 'unknown' : node.restored ? 'true' : 'false'}
                        data-queue-count={String(node.queueCount)}
                        data-role-state={roleState}
                        data-delivery-kind={deliveryKind}
                        data-open={isOpen ? 'true' : 'false'}
                        className="peer-board-flow-actor"
                        style={{ left: `${node.x}px`, top: `${node.y - 28}px` }}
                        onClick={() =>
                          setQueuePopoverSessionId((prev) =>
                            prev === node.member.sessionId ? null : node.member.sessionId,
                          )
                        }
                      >
                        {showLandOverlay && (
                          <span
                            key={`land:${flowAnimKey}`}
                            className="peer-board-flow-land-overlay"
                            data-role-state={roleState}
                            data-delivery-kind={deliveryKind}
                            aria-hidden
                          />
                        )}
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
                          {arrivedReceipt ? (
                            <span
                              key={`arrived:${flowAnimKey}`}
                              className="peer-board-flow-arrived block truncate text-11 font-medium text-[var(--text-secondary)]"
                              data-testid={`orca-peer-board-flow-arrived-${node.member.sessionId}`}
                              data-tone={arrivedReceipt.tone}
                            >
                              {formatReceiptLabel(arrivedReceipt)}
                            </span>
                          ) : (
                            <span className="block truncate text-11 text-[var(--text-secondary)]">
                              {idleSubtitle}
                            </span>
                          )}
                        </span>
                      </button>
                    );
                  })}

                  {[...canvasBellGroups.bySession.entries()].map(([sessionId, bells]) => {
                    const node = flowLayout.nodeBySessionId[sessionId];
                    if (!node) return null;
                    const visibleBells = bells.filter(
                      (bell) =>
                        !(
                          effectiveFocusedItem?.kind === 'review_notice'
                          && bell.role === 'lead'
                          && sessionId === focusedLeadSessionId
                          && bells.length === 1
                        ),
                    );
                    if (visibleBells.length === 0) return null;
                    return (
                      <div
                        key={`flow-bells:${sessionId}`}
                        className="peer-board-flow-bell-stack"
                        data-side={node.side}
                        style={{ left: `${node.x}px`, top: `${node.y + 30}px` }}
                      >
                        {visibleBells.map((bell) => {
                          const multiForRole = canvasBellGroups.roleCounts[bell.role] > 1;
                          const roleLabel =
                            bell.role === 'reporter'
                              ? t('orca.peerBoard.originalReporterShort')
                              : t('orca.peerBoard.reviewTriggerLabel');
                          const receiptLabel = formatReceiptLabel(bell.receipt);
                          const hint = bellHintsByPairKey[bell.pairKey] ?? '';
                          const visibleText = multiForRole && hint
                            ? `${receiptLabel} · ${hint}`
                            : `${roleLabel} · ${receiptLabel}`;
                          const fullTitle = multiForRole && hint
                            ? `${roleLabel} · ${receiptLabel} · ${hint}`
                            : `${roleLabel} · ${receiptLabel}`;
                          return (
                            <button
                              key={`flow:${bell.key}`}
                              type="button"
                              data-testid={
                                multiForRole
                                  ? `orca-peer-board-flow-bell-${bell.role}-${bell.reportMessageId}-${bell.correctionMessageId}`
                                  : `orca-peer-board-flow-bell-${bell.role}`
                              }
                              data-bell-role={bell.role}
                              data-report-id={bell.reportMessageId}
                              data-correction-id={bell.correctionMessageId}
                              data-ambient={bell.ambient ? 'true' : 'false'}
                              data-active={bell.active ? 'true' : 'false'}
                              data-tone={bell.receipt.tone}
                              title={fullTitle}
                              aria-label={fullTitle}
                              className="peer-board-other-bell"
                              onClick={() => {
                                const target = itemById[bell.itemId];
                                if (target) openTraceForItem(target);
                                else openDetailById(bell.reportMessageId, false);
                              }}
                            >
                              <BellRing size={11} className="shrink-0" aria-hidden />
                              <span className="truncate">{visibleText}</span>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}

                  {recipientQueueSnapshot
                    && flowLayout.nodeBySessionId[recipientQueueSnapshot.sessionId]
                    && renderQueuePopover({
                      left: `${flowLayout.hubLeft + 22}px`,
                      top: `${Math.max(16, Math.min(flowLayout.height - 240, flowLayout.nodeBySessionId[recipientQueueSnapshot.sessionId]!.y - 24))}px`,
                    })}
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
                        'rounded-lg px-2 py-0.5 text-12 font-medium',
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
                        'rounded-lg px-2 py-0.5 text-12 font-medium',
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
                    onClick={handleTraceBack}
                  >
                    <ArrowLeft size={13} aria-hidden />
                    {detailBackStack.length > 0
                      ? t('orca.peerBoard.backToPrevious')
                      : t('orca.peerBoard.streamTitle')}
                  </Button>
                  <h3 className="text-13 font-semibold text-[var(--text-primary)]">
                    {t('orca.peerBoard.traceTitle')}
                  </h3>
                </div>

                <div
                  data-testid="orca-peer-board-detail-panel"
                  data-detail-message-id={detailMessageId ?? ''}
                  className="min-h-0 flex-1 space-y-3 overflow-y-auto p-4"
                >
                  {sync.detailState.loading ? (
                    <div className="flex items-center gap-2 py-6 text-13 text-[var(--text-secondary)]">
                      <Spinner size={14} />
                      {t('orca.peerBoard.loadingDetail')}
                    </div>
                  ) : sync.detailState.errorCode || sync.detailState.errorMessage ? (
                    <div
                      data-testid="orca-peer-board-detail-error"
                      data-error-code={sync.detailState.errorCode ?? ''}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--error-border)] bg-[var(--error-bg)] p-3 text-12 text-[var(--error-fg)]"
                    >
                      <span>
                        {sync.detailState.errorCode === 'NOT_FOUND'
                        || sync.detailState.errorCode === 'MESSAGE_NOT_FOUND'
                          ? t('orca.peerBoard.error.detailNotFound')
                          : t('orca.peerBoard.error.detailFailed')}
                      </span>
                      {sync.detailState.messageId && (
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          tone="quiet"
                          data-testid="orca-peer-board-detail-retry"
                          onClick={() => {
                            if (sync.detailState.messageId) {
                              void sync.loadMessageDetail(sync.detailState.messageId);
                            }
                          }}
                        >
                          {t('orca.peerBoard.retry')}
                        </Button>
                      )}
                    </div>
                  ) : detailMessage && sync.detailState.detail ? (
                    <>
                      <div className="rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-3">
                        <div className="flex items-center justify-between gap-2 text-12">
                          <span className="font-semibold text-[var(--text-primary)]">
                            {displayNameOf(detailMessage.senderSessionId)} →{' '}
                            {displayNameOf(detailMessage.recipientSessionId)}
                          </span>
                          <time className="text-11 text-[var(--text-tertiary)] tabular-nums">
                            {formatBoardClock(detailMessage.createdAt)}
                          </time>
                        </div>
                        <div
                          data-testid="orca-peer-board-detail-id"
                          className="mt-1 font-mono text-11 text-[var(--text-tertiary)]"
                        >
                          {detailMessage.id}
                        </div>
                        {isInvalidatedBoardStatus(detailMessage.deliveryStatus) ? (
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
                            {detailMessage.body}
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
                              data-testid={`orca-peer-board-adopted-item-${adopted.id}`}
                              onClick={() => openDetailById(adopted.id, true)}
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

                      {detailReviewEntries.length > 0 && (
                        <div
                          className="space-y-2 rounded-xl border border-[var(--warning-fg)] bg-[var(--warning-bg-soft)] p-3"
                          data-testid="orca-peer-board-unaddressed-panel"
                        >
                          <div className="flex items-center gap-1.5 text-12 font-semibold text-[var(--warning-fg)]">
                            <BellRing size={13} aria-hidden />
                            {detailReviewEntries.length === 1 && detailReviewEntries[0]!.review.report.id === detailMessageId
                              ? t('orca.peerBoard.detail.unaddressedTitle', {
                                  count: detailReviewEntries[0]!.corrections.length,
                                })
                              : t('orca.peerBoard.detail.affectedReportsTitle', {
                                  count: detailReviewEntries.length,
                                })}
                          </div>
                          {detailReviewEntries.map(({ review, corrections }) => {
                            const multipleReports = detailReviewEntries.length > 1;
                            const showReportHeader = multipleReports || review.report.id !== detailMessageId;
                            return (
                              <div
                                key={review.report.id}
                                data-testid={`orca-peer-board-unaddressed-report-${review.report.id}`}
                                className="space-y-2"
                              >
                                {showReportHeader && (
                                  <button
                                    type="button"
                                    onClick={() => openDetailById(review.report.id, true)}
                                    className="flex w-full items-center justify-between gap-2 rounded-lg bg-[var(--surface-elevated)] px-2.5 py-1.5 text-left text-11 font-medium text-[var(--text-primary)] hover:bg-[var(--surface-hover-soft)]"
                                  >
                                    <span className="truncate">
                                      {displayNameOf(review.report.senderSessionId)} →{' '}
                                      {displayNameOf(review.report.recipientSessionId)}
                                    </span>
                                    <span className="font-mono text-[var(--text-tertiary)]">{review.report.id}</span>
                                  </button>
                                )}
                                {corrections.map((corr) => {
                                  const pair = resolveReviewPairsForItem({
                                    focusedItem: {
                                      kind: 'review_notice',
                                      id: `notice:${review.report.id}:${corr.id}:lead`,
                                      reportMessageId: review.report.id,
                                      correctionMessageId: corr.id,
                                      senderSessionId: SYSTEM_REVIEW_SENDER_ID,
                                      recipientSessionId: leadSessionId,
                                      recipientRole: 'lead',
                                      otherRecipientSessionId: review.report.senderSessionId,
                                      otherRecipientRole: 'reporter',
                                      createdAt: corr.createdAt,
                                      updatedAt: corr.updatedAt,
                                      summaryText: corr.summary,
                                      receipt: {
                                        tone: 'triggered',
                                        queuePosition: null,
                                        held: false,
                                        paused: false,
                                        errorCode: null,
                                      },
                                      otherReceipt: null,
                                      reportStatus: 'pending_review',
                                      resolvedByReportId: review.resolvedByReportId,
                                      correctionMessage: corr,
                                      reportMessage: review.report,
                                      clientId: null,
                                    },
                                    state: sync.state,
                                    pendingReviews: scopedPendingReviews,
                                    leadSessionId,
                                  })[0];
                                  const leadStatus = pair?.leadStatus ?? null;
                                  const reporterStatus = pair?.reporterStatus ?? null;
                                  const leadTestId = multipleReports
                                    ? `orca-peer-board-receipt-lead-${review.report.id}-${corr.id}`
                                    : `orca-peer-board-receipt-lead-${corr.id}`;
                                  const reporterTestId = multipleReports
                                    ? `orca-peer-board-receipt-reporter-${review.report.id}-${corr.id}`
                                    : `orca-peer-board-receipt-reporter-${corr.id}`;
                                  return (
                                    <div
                                      key={`${review.report.id}:${corr.id}`}
                                      data-testid={
                                        multipleReports
                                          ? `orca-peer-board-unaddressed-corr-${review.report.id}-${corr.id}`
                                          : `orca-peer-board-unaddressed-corr-${corr.id}`
                                      }
                                      data-report-id={review.report.id}
                                      data-correction-id={corr.id}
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
                                          data-testid={leadTestId}
                                          data-report-id={review.report.id}
                                          data-correction-id={corr.id}
                                          className="flex items-center justify-between gap-2 text-11"
                                        >
                                          <span className="font-medium text-[var(--text-primary)]">
                                            {displayNameOf(leadStatus?.targetSessionId || leadSessionId)}
                                          </span>
                                          <span
                                            className="peer-board-receipt-chip tabular-nums"
                                            data-tone={leadStatus?.receipt.tone ?? 'triggered'}
                                          >
                                            {leadStatus
                                              ? formatReceiptLabel(leadStatus.receipt)
                                              : t('orca.peerBoard.receipt.triggered')}
                                          </span>
                                        </div>
                                        <div
                                          data-testid={reporterTestId}
                                          data-report-id={review.report.id}
                                          data-correction-id={corr.id}
                                          className="flex items-center justify-between gap-2 text-11"
                                        >
                                          <span className="font-medium text-[var(--text-primary)]">
                                            {displayNameOf(
                                              reporterStatus?.targetSessionId || review.report.senderSessionId,
                                            )}{' '}
                                            <span className="text-[var(--text-tertiary)]">
                                              ({t('orca.peerBoard.originalReporter')})
                                            </span>
                                          </span>
                                          <span
                                            className="peer-board-receipt-chip tabular-nums"
                                            data-tone={reporterStatus?.receipt.tone ?? 'triggered'}
                                          >
                                            {reporterStatus
                                              ? formatReceiptLabel(reporterStatus.receipt)
                                              : t('orca.peerBoard.receipt.triggered')}
                                          </span>
                                        </div>
                                      </div>
                                    </div>
                                  );
                                })}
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
                              data-testid={`orca-peer-board-correction-item-${corr.id}`}
                              onClick={() => openDetailById(corr.id, true)}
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

                      {detailMessage.channelKind === 'peer'
                        && sync.detailState.detail.corrections.length === 0 && (
                        <div className="space-y-1.5" data-testid="orca-peer-board-detail-loaded-corrections">
                          {loadedLocalCorrections.length > 0 && (
                            <>
                              <h4 className="text-12 font-semibold text-[var(--text-secondary)]">
                                {t('orca.peerBoard.detail.loadedCorrectionsTitle')}
                              </h4>
                              {loadedLocalCorrections.map((corr) => (
                                <button
                                  key={corr.id}
                                  type="button"
                                  data-testid={`orca-peer-board-loaded-correction-${corr.id}`}
                                  onClick={() => openDetailById(corr.id, true)}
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
                            </>
                          )}
                          <p
                            data-testid="orca-peer-board-detail-loaded-corrections-scope-note"
                            className="text-11 text-[var(--text-tertiary)]"
                          >
                            {loadedLocalCorrections.length > 0
                              ? t('orca.peerBoard.detail.loadedCorrectionsScopeNote')
                              : t('orca.peerBoard.detail.loadedCorrectionsEmptyScopeNote')}
                          </p>
                        </div>
                      )}
                    </>
                  ) : (
                    <p className="text-12 text-[var(--text-secondary)]">{t('orca.peerBoard.detailEmpty')}</p>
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
