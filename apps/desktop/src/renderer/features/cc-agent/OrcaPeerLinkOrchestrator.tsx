import type {
  OrcaBoardLinkView,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
} from '@cindy/maker-shared/orca-peer-board-sync';
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Folder,
  GitBranch,
  Maximize2,
  Minus,
  Network,
  Plus,
  RefreshCw,
  Undo2,
  Unlink2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { PlatformGlyph } from '@/features/remote-connection-v2/PlatformGlyph';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  adoptServerLinksKeepingDraftEdits,
  applyPeerLinkChangeToDraft,
  computeDisconnectImpact,
  computePairPendingDeliveryCount,
  computePeerLinkDeltaChanges,
  createPeerLinkDraft,
  detectInvalidDraftEndpoints,
  detectPeerLinkConflicts,
  formatMemberWithDisambiguator,
  groupPeerLinkMembersByDevice,
  isPairActiveInDraft,
  listConnectedPeers,
  peerPairKey,
  undoPeerLinkDraft,
  type PeerDisconnectImpact,
  type PeerLinkConflict,
  type PeerLinkDraftState,
  type PeerLinkMemberInfo,
} from './orcaPeerLinkDraft';
import './orca-peer-link-orchestrator.css';

const MIN_ZOOM = 0.7;
const MAX_ZOOM = 1.3;
const ZOOM_STEP = 0.1;
const DRAG_THRESHOLD_PX = 8;

interface MeasuredWire {
  pairKey: string;
  peerSessionId: string;
  path: string;
}

interface OverlayWireGeometry {
  path: string;
  endX: number;
  endY: number;
}

interface PendingDisconnectPrompt {
  memberASessionId: string;
  memberBSessionId: string;
  pendingCount: number;
}

export interface OrcaPeerLinkOrchestratorProps {
  teamId: string;
  leadSessionId: string;
  leadName: string;
  leadModelLabel?: string;
  leadDeviceName: string;
  members: readonly PeerLinkMemberInfo[];
  localDeviceName: string;
  localPlatform: string | null;
  onReturnToTeam: () => void;
  onCloseDialog: () => void;
  onEscapeInterceptorChange?: (handler: (() => boolean) | null) => void;
  onCloseGuardChange?: (handler: ((afterLeave: () => void) => void) | null) => void;
}

function clampZoom(value: number): number {
  return Math.round(Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, value)) * 100) / 100;
}

function gridColumnCount(memberCount: number): 1 | 2 | 3 {
  if (memberCount <= 1) return 1;
  if (memberCount <= 4) return 2;
  return 3;
}

function computeWirePathBetweenRects(
  from: { x: number; y: number; w: number; h: number },
  to: { x: number; y: number; w: number; h: number },
): string {
  const fromCenterX = from.x + from.w / 2;
  const fromCenterY = from.y + from.h / 2;
  const toCenterX = to.x + to.w / 2;
  const toCenterY = to.y + to.h / 2;
  const dx = toCenterX - fromCenterX;
  const dy = toCenterY - fromCenterY;

  if (Math.abs(dx) < Math.min(from.w, to.w) * 0.55) {
    const startX = from.x + from.w;
    const startY = fromCenterY;
    const endX = to.x + to.w;
    const endY = toCenterY;
    const bulge = Math.max(28, Math.min(54, Math.abs(dy) * 0.25 + 24));
    return `M ${startX} ${startY} C ${startX + bulge} ${startY} ${endX + bulge} ${endY} ${endX} ${endY}`;
  }

  const goingRight = dx >= 0;
  const startX = goingRight ? from.x + from.w : from.x;
  const startY = fromCenterY;
  const endX = goingRight ? to.x : to.x + to.w;
  const endY = toCenterY;
  const span = Math.max(28, Math.min(96, Math.abs(endX - startX) * 0.45));
  const dir = goingRight ? 1 : -1;
  return `M ${startX} ${startY} C ${startX + dir * span} ${startY} ${endX - dir * span} ${endY} ${endX} ${endY}`;
}

function computeFollowingWire(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): OverlayWireGeometry {
  const dx = endX - startX;
  const dy = endY - startY;
  const dist = Math.hypot(dx, dy);
  const dir = dx >= 0 ? 1 : -1;
  const handle = Math.max(26, Math.min(110, Math.abs(dx) * 0.45));
  const path = dist < 36
    ? `M ${startX} ${startY} c 44 -34 46 34 ${dx} ${dy}`
    : `M ${startX} ${startY} C ${startX + dir * handle} ${startY} ${endX - dir * handle} ${endY} ${endX} ${endY}`;
  return { path, endX, endY };
}

export function OrcaPeerLinkOrchestrator({
  teamId,
  leadSessionId,
  leadName,
  leadModelLabel,
  leadDeviceName,
  members,
  localDeviceName,
  localPlatform,
  onReturnToTeam,
  onCloseDialog,
  onEscapeInterceptorChange,
  onCloseGuardChange,
}: OrcaPeerLinkOrchestratorProps) {
  const { t } = useTranslation();
  const translateRef = useRef(t);
  translateRef.current = t;
  const [draft, setDraft] = useState<PeerLinkDraftState>(() => createPeerLinkDraft([]));
  const [liveQueue, setLiveQueue] = useState<OrcaBoardLiveQueueOverlay | null>(null);
  const [peerMessages, setPeerMessages] = useState<readonly OrcaBoardMessageSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [disabledExternally, setDisabledExternally] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [conflicts, setConflicts] = useState<readonly PeerLinkConflict[]>([]);
  const [latestServerLinks, setLatestServerLinks] = useState<readonly OrcaBoardLinkView[]>([]);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [pendingDisconnect, setPendingDisconnect] = useState<PendingDisconnectPrompt | null>(null);
  const [leaveGuardAction, setLeaveGuardAction] = useState<(() => void) | null>(null);
  const [zoom, setZoom] = useState(1);
  const [hoveredWireKey, setHoveredWireKey] = useState<string | null>(null);
  const [wires, setWires] = useState<readonly MeasuredWire[]>([]);

  const [armedSessionId, setArmedSessionId] = useState<string | null>(null);
  const [pointerClient, setPointerClient] = useState<{ x: number; y: number } | null>(null);
  const [hoverTargetSessionId, setHoverTargetSessionId] = useState<string | null>(null);
  const [hoverTargetKind, setHoverTargetKind] = useState<'connectable' | 'linked' | 'self' | 'remote' | 'lead' | null>(null);
  const [overlayWire, setOverlayWire] = useState<OverlayWireGeometry | null>(null);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const localBoardRef = useRef<HTMLDivElement | null>(null);
  const wiresSvgRef = useRef<SVGSVGElement | null>(null);
  const cardRefs = useRef(new Map<string, HTMLButtonElement>());
  const portRefs = useRef(new Map<string, HTMLButtonElement>());
  const dragStateRef = useRef<{ startX: number; startY: number; moved: boolean } | null>(null);
  const handledPortPointerDownRef = useRef<{ sessionId: string; at: number } | null>(null);
  const suppressCardClickUntilRef = useRef(0);
  const mountedRef = useRef(true);
  const loadSeqRef = useRef(0);
  const savingRef = useRef(false);
  const pendingAfterSaveRef = useRef<(() => void) | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const connectableMembers = useMemo(
    () => members.filter((member) => member.connectable),
    [members],
  );
  const connectableSessionIds = useMemo(
    () => new Set(connectableMembers.map((member) => member.sessionId)),
    [connectableMembers],
  );
  const memberBySessionId = useMemo(
    () => new Map(members.map((member) => [member.sessionId, member])),
    [members],
  );
  const deviceGroups = useMemo(
    () => groupPeerLinkMembersByDevice(members, localDeviceName, localPlatform),
    [members, localDeviceName, localPlatform],
  );

  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    () => connectableMembers[0]?.sessionId ?? members[0]?.sessionId ?? null,
  );

  useEffect(() => {
    if (activeSessionId && memberBySessionId.has(activeSessionId)) return;
    setActiveSessionId(connectableMembers[0]?.sessionId ?? members[0]?.sessionId ?? null);
  }, [activeSessionId, connectableMembers, memberBySessionId, members]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const deltaChanges = useMemo(() => computePeerLinkDeltaChanges(draft), [draft]);
  const isDirty = deltaChanges.length > 0;
  const disconnectImpacts = useMemo<PeerDisconnectImpact[]>(
    () => computeDisconnectImpact({ changes: deltaChanges, liveQueue, messages: peerMessages }),
    [deltaChanges, liveQueue, peerMessages],
  );
  const activeMember = activeSessionId ? memberBySessionId.get(activeSessionId) ?? null : null;
  const activeConnectedPeers = useMemo(
    () => (activeSessionId ? listConnectedPeers(draft, activeSessionId, connectableSessionIds) : []),
    [activeSessionId, connectableSessionIds, draft],
  );

  const memberDisplay = useCallback(
    (sessionId: string): string => {
      const member = memberBySessionId.get(sessionId);
      return member ? formatMemberWithDisambiguator(member) : sessionId;
    },
    [memberBySessionId],
  );

  const mapBackendError = useCallback(
    (errorCode: string, fallbackMessage?: string): string => {
      const tr = translateRef.current;
      switch (errorCode) {
        case 'INVALID_MEMBER':
          return tr('orca.peerLink.errors.invalidMember');
        case 'CROSS_DEVICE_UNSUPPORTED':
          return tr('orca.peerLink.errors.crossDeviceUnsupported');
        case 'UNSUPPORTED_CAPABILITY':
          return tr('orca.peerLink.errors.unsupportedCapability');
        case 'USER_DECISION_LOCKED':
          return tr('orca.peerLink.errors.userDecisionLocked');
        case 'PEER_COLLAB_DISABLED':
        case 'FEATURE_DISABLED':
          return tr('orca.peerLink.errors.featureDisabled');
        case 'DISABLE_CLEANUP_PENDING':
          return tr('orca.peerLink.errors.cleanupPending');
        case 'TEAM_NOT_ACTIVE':
        case 'TEAM_NOT_FOUND':
          return tr('orca.peerLink.errors.teamInactive');
        default:
          return fallbackMessage || tr('orca.peerLink.errors.saveFailed');
      }
    },
    [],
  );

  const fetchSnapshot = useCallback(async () => {
    const api = window.electronAPI?.orcaPeerCollab;
    if (!api?.getBoardSnapshot) {
      return { ok: false as const, errorCode: 'PRECONDITION_FAILED', message: translateRef.current('orca.peerLink.errors.loadFailed') };
    }
    return api.getBoardSnapshot({
      teamId,
      callerSessionId: leadSessionId,
      callerRole: 'lead',
      channelKind: 'peer',
      limit: 100,
      includeLinks: true,
      includeLiveQueue: true,
    });
  }, [leadSessionId, teamId]);

  const loadInitialLinks = useCallback(async () => {
    const seq = ++loadSeqRef.current;
    const owner = getDataOwnerGeneration();
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setConflicts([]);
    setDisabledExternally(false);
    try {
      const response = await fetchSnapshot();
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== loadSeqRef.current) return;
      if (!response.ok) {
        if (response.errorCode === 'FEATURE_DISABLED' || response.errorCode === 'PEER_COLLAB_DISABLED') {
          setDisabledExternally(true);
        }
        setLoadError(mapBackendError(response.errorCode, response.message));
        setLoading(false);
        return;
      }
      setDraft(createPeerLinkDraft(response.links));
      setLatestServerLinks(response.links);
      setLiveQueue(response.liveQueue ?? null);
      setPeerMessages(response.messages);
      setLoading(false);
    } catch {
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== loadSeqRef.current) return;
      setLoadError(translateRef.current('orca.peerLink.errors.loadFailed'));
      setLoading(false);
    }
  }, [fetchSnapshot, mapBackendError]);

  useEffect(() => {
    void loadInitialLinks();
  }, [loadInitialLinks]);

  useEffect(() => {
    const api = window.electronAPI?.orcaPeerCollab;
    if (!api?.onBoardChanged) return;
    const owner = getDataOwnerGeneration();
    const unsubscribe = api.onBoardChanged((event) => {
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      if (event.kind === 'disabled') {
        setDisabledExternally(true);
        setSaveConfirmOpen(false);
        setSaveError(translateRef.current('orca.peerLink.errors.featureDisabled'));
        return;
      }
      if (event.teamId && event.teamId !== teamId) return;
      if (event.kind === 'links_changed' || event.kind === 'team_reset') {
        void fetchSnapshot().then((response) => {
          if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || !response.ok) return;
          setLatestServerLinks(response.links);
          setLiveQueue(response.liveQueue ?? null);
          setPeerMessages(response.messages);
          const { conflicts: detected, nonConflictingRebasedDraft } = detectPeerLinkConflicts({
            draft: draftRef.current,
            latestServerLinks: response.links,
          });
          setDraft(nonConflictingRebasedDraft);
          setConflicts(detected);
        }).catch(() => undefined);
      } else if (event.kind === 'queue_changed') {
        if (api.getBoardLiveQueue) {
          void api.getBoardLiveQueue({
            teamId,
            callerSessionId: leadSessionId,
            callerRole: 'lead',
          }).then((res) => {
            if (mountedRef.current && isDataOwnerGenerationCurrent(owner) && res.ok) {
              setLiveQueue(res.liveQueue);
            }
          }).catch(() => undefined);
        }
      }
    });
    return unsubscribe;
  }, [fetchSnapshot, leadSessionId, teamId]);

  const cancelWire = useCallback(() => {
    dragStateRef.current = null;
    setArmedSessionId(null);
    setPointerClient(null);
    setHoverTargetSessionId(null);
    setHoverTargetKind(null);
    setOverlayWire(null);
  }, []);

  const recomputeOverlayWire = useCallback(
    (sourceSessionId: string, clientX: number, clientY: number) => {
      const portEl = portRefs.current.get(sourceSessionId);
      if (!portEl) {
        setOverlayWire(null);
        return;
      }
      const rect = portEl.getBoundingClientRect();
      setOverlayWire(computeFollowingWire(
        rect.left + rect.width / 2,
        rect.top + rect.height / 2,
        clientX,
        clientY,
      ));
    },
    [],
  );

  const inspectPointTarget = useCallback(
    (clientX: number, clientY: number, sourceSessionId: string) => {
      const el = document.elementFromPoint(clientX, clientY);
      if (!el) return { sessionId: null, kind: null as typeof hoverTargetKind };
      if (el.closest('[data-peer-lead="true"]')) {
        return { sessionId: null, kind: 'lead' as const };
      }
      const card = el.closest<HTMLElement>('[data-peer-session-id]');
      if (!card) return { sessionId: null, kind: null as typeof hoverTargetKind };
      const targetSessionId = card.dataset.peerSessionId ?? null;
      if (!targetSessionId) return { sessionId: null, kind: null as typeof hoverTargetKind };
      if (targetSessionId === sourceSessionId) {
        return { sessionId: targetSessionId, kind: 'self' as const };
      }
      const targetMember = memberBySessionId.get(targetSessionId);
      if (!targetMember || !targetMember.connectable) {
        return { sessionId: targetSessionId, kind: 'remote' as const };
      }
      if (isPairActiveInDraft(draftRef.current, sourceSessionId, targetSessionId)) {
        return { sessionId: targetSessionId, kind: 'linked' as const };
      }
      return { sessionId: targetSessionId, kind: 'connectable' as const };
    },
    [memberBySessionId],
  );

  const completeWireToTarget = useCallback(
    (sourceSessionId: string, targetSessionId: string) => {
      if (sourceSessionId === targetSessionId) {
        cancelWire();
        return;
      }
      const targetMember = memberBySessionId.get(targetSessionId);
      if (!targetMember || !targetMember.connectable) {
        toast.error(t('orca.peerLink.remoteUnconnectableToast'));
        cancelWire();
        return;
      }
      if (isPairActiveInDraft(draftRef.current, sourceSessionId, targetSessionId)) {
        toast.info(t('orca.peerLink.alreadyConnectedToast'));
        cancelWire();
        return;
      }
      setDraft((prev) => applyPeerLinkChangeToDraft(prev, sourceSessionId, targetSessionId, 'connect').draft);
      setSaveError(null);
      setConflicts((prev) => {
        const key = peerPairKey(sourceSessionId, targetSessionId);
        return key ? prev.filter((item) => item.pairKey !== key) : prev;
      });
      cancelWire();
    },
    [cancelWire, memberBySessionId, t],
  );

  useEffect(() => {
    if (!armedSessionId) return;
    const onPointerMove = (event: PointerEvent) => {
      const drag = dragStateRef.current;
      if (drag && !drag.moved) {
        if (Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) >= DRAG_THRESHOLD_PX) {
          drag.moved = true;
        }
      }
      setPointerClient({ x: event.clientX, y: event.clientY });
      recomputeOverlayWire(armedSessionId, event.clientX, event.clientY);
      const hit = inspectPointTarget(event.clientX, event.clientY, armedSessionId);
      setHoverTargetSessionId(hit.sessionId);
      setHoverTargetKind(hit.kind);
    };
    const onPointerUp = (event: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;
      dragStateRef.current = null;
      if (drag.moved) {
        suppressCardClickUntilRef.current = performance.now() + 260;
        const hit = inspectPointTarget(event.clientX, event.clientY, armedSessionId);
        if (hit.kind === 'connectable' && hit.sessionId) {
          completeWireToTarget(armedSessionId, hit.sessionId);
        } else if (hit.kind === 'linked') {
          toast.info(t('orca.peerLink.alreadyConnectedToast'));
          cancelWire();
        } else if (hit.kind === 'remote') {
          toast.error(t('orca.peerLink.remoteUnconnectableToast'));
          cancelWire();
        } else {
          cancelWire();
        }
        handledPortPointerDownRef.current = null;
      }
    };
    const onPointerCancel = () => cancelWire();
    const onBlur = () => cancelWire();
    const onSync = () => {
      if (pointerClient) {
        recomputeOverlayWire(armedSessionId, pointerClient.x, pointerClient.y);
      }
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerCancel);
    window.addEventListener('blur', onBlur);
    window.addEventListener('resize', onSync);
    window.addEventListener('scroll', onSync, true);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerCancel);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('resize', onSync);
      window.removeEventListener('scroll', onSync, true);
    };
  }, [armedSessionId, cancelWire, completeWireToTarget, inspectPointTarget, pointerClient, recomputeOverlayWire, t]);

  useEffect(() => {
    if (!armedSessionId || !pointerClient) return;
    recomputeOverlayWire(armedSessionId, pointerClient.x, pointerClient.y);
  }, [armedSessionId, pointerClient, recomputeOverlayWire, zoom]);

  const measureStaticWires = useCallback(() => {
    const svg = wiresSvgRef.current;
    if (!svg || !activeSessionId) {
      setWires([]);
      return;
    }
    const originCard = cardRefs.current.get(activeSessionId);
    if (!originCard) {
      setWires([]);
      return;
    }
    const svgRect = svg.getBoundingClientRect();
    const toLocal = (el: HTMLElement) => {
      const rect = el.getBoundingClientRect();
      return {
        x: (rect.left - svgRect.left) / zoom,
        y: (rect.top - svgRect.top) / zoom,
        w: rect.width / zoom,
        h: rect.height / zoom,
      };
    };
    const fromRect = toLocal(originCard);
    const nextWires: MeasuredWire[] = [];
    for (const peerSessionId of activeConnectedPeers) {
      const targetCard = cardRefs.current.get(peerSessionId);
      const key = peerPairKey(activeSessionId, peerSessionId);
      if (!targetCard || !key) continue;
      nextWires.push({
        pairKey: key,
        peerSessionId,
        path: computeWirePathBetweenRects(fromRect, toLocal(targetCard)),
      });
    }
    setWires(nextWires);
  }, [activeConnectedPeers, activeSessionId, zoom]);

  useLayoutEffect(() => {
    measureStaticWires();
  }, [measureStaticWires, members, loading]);

  useEffect(() => {
    const board = localBoardRef.current;
    if (!board || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measureStaticWires);
      return () => window.removeEventListener('resize', measureStaticWires);
    }
    const observer = new ResizeObserver(() => measureStaticWires());
    observer.observe(board);
    window.addEventListener('resize', measureStaticWires);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measureStaticWires);
    };
  }, [measureStaticWires]);

  const requestLeave = useCallback(
    (action: () => void) => {
      if (saving) return;
      if (armedSessionId) cancelWire();
      if (isDirty) {
        setLeaveGuardAction(() => action);
        return;
      }
      action();
    },
    [armedSessionId, cancelWire, isDirty, saving],
  );

  useEffect(() => {
    onEscapeInterceptorChange?.(() => {
      if (armedSessionId) {
        cancelWire();
        return true;
      }
      if (pendingDisconnect) {
        setPendingDisconnect(null);
        return true;
      }
      if (saveConfirmOpen) {
        setSaveConfirmOpen(false);
        return true;
      }
      if (leaveGuardAction) {
        setLeaveGuardAction(null);
        return true;
      }
      if (isDirty) {
        setLeaveGuardAction(() => onCloseDialog);
        return true;
      }
      return false;
    });
    return () => onEscapeInterceptorChange?.(null);
  }, [armedSessionId, cancelWire, isDirty, leaveGuardAction, onCloseDialog, onEscapeInterceptorChange, pendingDisconnect, saveConfirmOpen]);

  useEffect(() => {
    onCloseGuardChange?.((afterLeave) => requestLeave(afterLeave));
    return () => onCloseGuardChange?.(null);
  }, [onCloseGuardChange, requestLeave]);

  const handlePortPointerDown = (sessionId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
    if ((event.button ?? 0) !== 0 || disabledExternally || saving) return;
    event.stopPropagation();
    event.preventDefault();
    handledPortPointerDownRef.current = { sessionId, at: performance.now() };
    if (armedSessionId === sessionId) {
      cancelWire();
      return;
    }
    dragStateRef.current = { startX: event.clientX, startY: event.clientY, moved: false };
    setArmedSessionId(sessionId);
    setPointerClient({ x: event.clientX, y: event.clientY });
    setHoverTargetSessionId(null);
    setHoverTargetKind(null);
    recomputeOverlayWire(sessionId, event.clientX, event.clientY);
  };

  const handlePortClick = (sessionId: string, event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    const recentPointerDown = handledPortPointerDownRef.current;
    if (recentPointerDown && recentPointerDown.sessionId === sessionId && performance.now() - recentPointerDown.at < 600) {
      handledPortPointerDownRef.current = null;
      return;
    }
    handledPortPointerDownRef.current = null;
    if (armedSessionId === sessionId) {
      cancelWire();
      return;
    }
    if (disabledExternally || saving) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    setArmedSessionId(sessionId);
    setPointerClient({ x: cx, y: cy });
    recomputeOverlayWire(sessionId, cx, cy);
  };

  const handleCardClick = (member: PeerLinkMemberInfo, event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (performance.now() < suppressCardClickUntilRef.current) return;
    if (armedSessionId) {
      completeWireToTarget(armedSessionId, member.sessionId);
      return;
    }
    setActiveSessionId(member.sessionId);
  };

  const handleBlankSurfaceClick = () => {
    if (armedSessionId) {
      cancelWire();
    }
  };

  const handleAskDisconnect = (peerSessionId: string) => {
    if (!activeSessionId || armedSessionId || disabledExternally || saving) return;
    if (!isPairActiveInDraft(draft, activeSessionId, peerSessionId)) return;
    const pendingCount = computePairPendingDeliveryCount({
      memberASessionId: activeSessionId,
      memberBSessionId: peerSessionId,
      liveQueue,
      messages: peerMessages,
    });
    setPendingDisconnect({
      memberASessionId: activeSessionId,
      memberBSessionId: peerSessionId,
      pendingCount,
    });
  };

  const confirmDisconnectInDraft = () => {
    if (!pendingDisconnect) return;
    const { memberASessionId, memberBSessionId } = pendingDisconnect;
    setDraft((prev) => applyPeerLinkChangeToDraft(prev, memberASessionId, memberBSessionId, 'disconnect').draft);
    setPendingDisconnect(null);
    setSaveError(null);
  };

  const beginSaveFlow = useCallback(async (allowOverrideConflicts = false) => {
    if (disabledExternally || saving || deltaChanges.length === 0) return;
    const invalidChanges = detectInvalidDraftEndpoints(deltaChanges, members);
    if (invalidChanges.length > 0) {
      setSaveError(t('orca.peerLink.errors.invalidMember'));
      return;
    }
    setSaveError(null);
    if (allowOverrideConflicts) {
      const rebased = adoptServerLinksKeepingDraftEdits(draftRef.current, latestServerLinks);
      draftRef.current = rebased;
      setDraft(rebased);
      setConflicts([]);
      const remainingDelta = computePeerLinkDeltaChanges(rebased);
      if (remainingDelta.length === 0) {
        toast.info(t('orca.peerLink.alreadySynced'));
        const afterSave = pendingAfterSaveRef.current;
        pendingAfterSaveRef.current = null;
        afterSave?.();
        return;
      }
      setSaveConfirmOpen(true);
      return;
    }
    const owner = getDataOwnerGeneration();
    setSaving(true);
    try {
      const fresh = await fetchSnapshot();
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      setSaving(false);
      if (!fresh.ok) {
        if (fresh.errorCode === 'FEATURE_DISABLED' || fresh.errorCode === 'PEER_COLLAB_DISABLED') {
          setDisabledExternally(true);
        }
        setSaveError(mapBackendError(fresh.errorCode, fresh.message));
        return;
      }
      setLatestServerLinks(fresh.links);
      setLiveQueue(fresh.liveQueue ?? null);
      setPeerMessages(fresh.messages);
      const { conflicts: detected, nonConflictingRebasedDraft } = detectPeerLinkConflicts({
        draft: draftRef.current,
        latestServerLinks: fresh.links,
      });
      setDraft(nonConflictingRebasedDraft);
      if (detected.length > 0) {
        setConflicts(detected);
        return;
      }
      setConflicts([]);
      const remainingDelta = computePeerLinkDeltaChanges(nonConflictingRebasedDraft);
      if (remainingDelta.length === 0) {
        toast.info(t('orca.peerLink.alreadySynced'));
        const afterSave = pendingAfterSaveRef.current;
        pendingAfterSaveRef.current = null;
        afterSave?.();
        return;
      }
      setSaveConfirmOpen(true);
    } catch {
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      setSaving(false);
      pendingAfterSaveRef.current = null;
      setSaveError(t('orca.peerLink.errors.saveFailed'));
    }
  }, [deltaChanges, disabledExternally, fetchSnapshot, latestServerLinks, mapBackendError, members, saving, t]);

  const executeSave = useCallback(async () => {
    if (savingRef.current) return;
    const api = window.electronAPI?.orcaPeerCollab;
    const changes = computePeerLinkDeltaChanges(draftRef.current);
    if (!api?.setTeamLinks || changes.length === 0) {
      setSaveConfirmOpen(false);
      pendingAfterSaveRef.current = null;
      return;
    }
    const owner = getDataOwnerGeneration();
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      const response = await api.setTeamLinks({
        teamId,
        actor: 'user',
        changes: changes.map(({ memberASessionId, memberBSessionId, action }) => ({
          memberASessionId,
          memberBSessionId,
          action,
        })),
      });
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner)) {
        savingRef.current = false;
        return;
      }
      if (!response.ok) {
        savingRef.current = false;
        setSaving(false);
        setSaveConfirmOpen(false);
        pendingAfterSaveRef.current = null;
        if (response.errorCode === 'FEATURE_DISABLED' || response.errorCode === 'PEER_COLLAB_DISABLED') {
          setDisabledExternally(true);
        }
        setSaveError(mapBackendError(response.errorCode, response.message));
        return;
      }
      const refreshed = await fetchSnapshot();
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner)) {
        savingRef.current = false;
        return;
      }
      savingRef.current = false;
      setSaving(false);
      setSaveConfirmOpen(false);
      setConflicts([]);
      if (refreshed.ok) {
        setDraft(createPeerLinkDraft(refreshed.links));
        setLatestServerLinks(refreshed.links);
        setLiveQueue(refreshed.liveQueue ?? null);
        setPeerMessages(refreshed.messages);
      } else {
        setDraft(createPeerLinkDraft(response.links));
        setLatestServerLinks(response.links);
      }
      toast.success(translateRef.current('orca.peerLink.savedToast', { count: changes.length }));
      const afterSave = pendingAfterSaveRef.current;
      pendingAfterSaveRef.current = null;
      afterSave?.();
    } catch {
      savingRef.current = false;
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner)) return;
      setSaving(false);
      setSaveConfirmOpen(false);
      pendingAfterSaveRef.current = null;
      setSaveError(translateRef.current('orca.peerLink.errors.saveFailed'));
    }
  }, [fetchSnapshot, mapBackendError, teamId]);

  const handleFitZoom = () => {
    const viewport = viewportRef.current;
    const stage = stageRef.current;
    if (!viewport || !stage) {
      setZoom(1);
      return;
    }
    const availableW = Math.max(320, viewport.clientWidth - 40);
    const availableH = Math.max(240, viewport.clientHeight - 40);
    const naturalW = stage.scrollWidth || availableW;
    const naturalH = stage.scrollHeight || availableH;
    const fitted = clampZoom(Math.min(1, availableW / naturalW, availableH / naturalH));
    setZoom(fitted);
  };

  const wireHintText = useMemo(() => {
    if (!armedSessionId) {
      return t('orca.peerLink.wireHintIdle');
    }
    const originName = memberDisplay(armedSessionId);
    if (hoverTargetKind === 'connectable' && hoverTargetSessionId) {
      return t('orca.peerLink.wireHintConnect', {
        from: originName,
        to: memberDisplay(hoverTargetSessionId),
      });
    }
    if (hoverTargetKind === 'linked') {
      return t('orca.peerLink.wireHintAlreadyLinked');
    }
    if (hoverTargetKind === 'remote') {
      return t('orca.peerLink.wireHintRemoteBlocked');
    }
    if (hoverTargetKind === 'lead') {
      return t('orca.peerLink.wireHintLeadAlwaysConnected');
    }
    return t('orca.peerLink.wireHintWiring', { from: originName });
  }, [armedSessionId, hoverTargetKind, hoverTargetSessionId, memberDisplay, t]);

  const connectCount = deltaChanges.filter((item) => item.action === 'connect').length;
  const disconnectCount = deltaChanges.filter((item) => item.action === 'disconnect').length;

  return (
    <div
      className="peer-link-shell flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="orca-peer-link-orchestrator"
      data-wiring={armedSessionId ? 'true' : undefined}
      onClick={handleBlankSurfaceClick}
    >
      <header className="flex h-[68px] shrink-0 min-w-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            tone="quiet"
            className="shrink-0 gap-1.5"
            data-testid="peer-link-back-button"
            disabled={saving}
            onClick={(event) => {
              event.stopPropagation();
              requestLeave(onReturnToTeam);
            }}
          >
            <ArrowLeft size={14} aria-hidden />
            {t('orca.peerLink.backToTeam')}
          </Button>
          <div className="min-w-0 flex-1">
            <h2 className="truncate text-16 font-semibold text-[var(--text-primary)]">
              {t('orca.peerLink.title')}
            </h2>
            <p className="truncate text-12 text-[var(--text-secondary)] tabular-nums">
              {t('orca.peerLink.subtitle', { lead: leadName, count: members.length })}
            </p>
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-1.5" onClick={(event) => event.stopPropagation()}>
          <div
            className="flex items-center rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-0.5"
            role="group"
            aria-label={t('orca.peerLink.zoomControls')}
          >
            <Tip text={t('orca.peerLink.zoomOut')}>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                tone="quiet"
                className="h-7 w-7 px-0"
                data-testid="peer-link-zoom-out"
                aria-label={t('orca.peerLink.zoomOut')}
                disabled={zoom <= MIN_ZOOM}
                onClick={() => setZoom((current) => clampZoom(current - ZOOM_STEP))}
              >
                <Minus size={13} aria-hidden />
              </Button>
            </Tip>
            <button
              type="button"
              className="min-w-[46px] px-1.5 text-center text-12 font-medium text-[var(--text-secondary)] tabular-nums hover:text-[var(--text-primary)]"
              data-testid="peer-link-zoom-reset"
              aria-label={t('orca.peerLink.zoomReset')}
              onClick={() => setZoom(1)}
            >
              {`${Math.round(zoom * 100)}%`}
            </button>
            <Tip text={t('orca.peerLink.zoomIn')}>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                tone="quiet"
                className="h-7 w-7 px-0"
                data-testid="peer-link-zoom-in"
                aria-label={t('orca.peerLink.zoomIn')}
                disabled={zoom >= MAX_ZOOM}
                onClick={() => setZoom((current) => clampZoom(current + ZOOM_STEP))}
              >
                <Plus size={13} aria-hidden />
              </Button>
            </Tip>
            <Tip text={t('orca.peerLink.zoomFit')}>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                tone="quiet"
                className="h-7 w-7 px-0"
                data-testid="peer-link-zoom-fit"
                aria-label={t('orca.peerLink.zoomFit')}
                onClick={handleFitZoom}
              >
                <Maximize2 size={13} aria-hidden />
              </Button>
            </Tip>
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            tone="quiet"
            className="w-7 px-0"
            aria-label={t('orca.teamView.close')}
            disabled={saving}
            onClick={() => requestLeave(onCloseDialog)}
          >
            <X size={16} aria-hidden />
          </Button>
        </div>
      </header>

      {conflicts.length > 0 && (
        <div
          role="alert"
          data-testid="peer-link-conflict-banner"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-3 text-12"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex min-w-0 flex-1 items-start gap-2">
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-[var(--warning-fg)]" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="font-medium text-[var(--text-primary)]">
                {t('orca.peerLink.conflictTitle', { count: conflicts.length })}
              </p>
              <ul className="space-y-0.5 text-[var(--text-secondary)]">
                {conflicts.map((conflict) => {
                  const actorLabel = conflict.latestDecisionSource === 'lead'
                    ? t('orca.peerLink.actorLead')
                    : t('orca.peerLink.actorOtherSession');
                  const statusLabel = conflict.latestStatus === 'active'
                    ? t('orca.peerLink.statusConnected')
                    : t('orca.peerLink.statusDisconnected');
                  return (
                    <li key={conflict.pairKey}>
                      {t('orca.peerLink.conflictItem', {
                        memberA: memberDisplay(conflict.memberASessionId),
                        memberB: memberDisplay(conflict.memberBSessionId),
                        actor: actorLabel,
                        status: statusLabel,
                      })}
                    </li>
                  );
                })}
              </ul>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="peer-link-conflict-reload"
              disabled={saving}
              onClick={() => {
                pendingAfterSaveRef.current = null;
                void loadInitialLinks();
              }}
            >
              <RefreshCw size={13} aria-hidden />
              {t('orca.peerLink.reloadLatest')}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="cta"
              palette="confirmation"
              data-testid="peer-link-conflict-override"
              disabled={saving || disabledExternally}
              onClick={() => void beginSaveFlow(true)}
            >
              {t('orca.peerLink.overrideWithUserDecision')}
            </Button>
          </div>
        </div>
      )}

      {(loadError || saveError) && (
        <div
          role="alert"
          data-testid="peer-link-error-banner"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-2.5 text-12 text-[var(--error-fg)]"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" aria-hidden />
            <span className="min-w-0">{saveError ?? loadError}</span>
          </div>
          {!disabledExternally && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="peer-link-retry-load"
              onClick={() => void loadInitialLinks()}
            >
              <RefreshCw size={13} aria-hidden />
              {t('orca.peerLink.reloadLatest')}
            </Button>
          )}
        </div>
      )}

      <div
        ref={viewportRef}
        data-testid="peer-link-viewport"
        className="peer-link-viewport min-h-0 flex-1 overflow-auto overscroll-contain px-5 py-6"
      >
        {loading ? (
          <div className="flex h-full min-h-[260px] flex-col items-center justify-center gap-2 text-13 text-[var(--text-secondary)]">
            <Spinner size="md" />
            <span>{t('orca.peerLink.loading')}</span>
          </div>
        ) : (
          <div
            ref={stageRef}
            className="peer-link-stage flex flex-col items-center"
            style={{ transform: `scale(${zoom})` } as CSSProperties}
          >
            <div
              data-peer-lead="true"
              data-testid="peer-link-lead-card"
              onClick={(event) => {
                if (armedSessionId) {
                  event.stopPropagation();
                  cancelWire();
                }
              }}
              className="flex w-full max-w-[340px] items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-3"
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-full bg-[var(--surface-chip)] text-[var(--text-primary)]">
                <Network size={18} aria-hidden />
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-14 font-semibold text-[var(--text-primary)]">
                  {t('orca.peerLink.leadCardTitle', { name: leadName })}
                </p>
                <p className="truncate text-12 text-[var(--text-secondary)]">
                  {t('orca.peerLink.leadAlwaysConnected')}
                </p>
                {(leadModelLabel || leadDeviceName) && (
                  <p className="truncate text-11 text-[var(--text-tertiary)]">
                    {[leadModelLabel, leadDeviceName].filter(Boolean).join(' · ')}
                  </p>
                )}
              </div>
            </div>

            <div className="h-8 w-px bg-[var(--border-default)]" aria-hidden />

            <div className="flex w-full flex-col gap-4">
              {deviceGroups.map((group) => {
                const columns = gridColumnCount(group.members.length);
                return (
                  <section
                    key={group.deviceId ?? 'local'}
                    ref={!group.isRemote ? localBoardRef : undefined}
                    data-testid={group.isRemote ? `peer-link-remote-device-${group.deviceId}` : 'peer-link-local-device'}
                    className={cn(
                      'relative rounded-xl border p-5',
                      group.isRemote ? 'peer-link-board-remote' : 'peer-link-board',
                    )}
                  >
                    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="grid size-8 shrink-0 place-items-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-primary)]">
                          <PlatformGlyph platform={group.platform} isMobile={false} size={16} />
                        </span>
                        <div className="min-w-0">
                          <div className="flex items-center gap-2">
                            <h3 className="truncate text-14 font-semibold text-[var(--text-primary)]">
                              {group.name}
                            </h3>
                            {group.isRemote && (
                              <Badge tone="outline" className="text-11">
                                {t('orca.peerLink.remoteUnsupportedBadge')}
                              </Badge>
                            )}
                          </div>
                          {group.isRemote && (
                            <p className="text-12 text-[var(--text-secondary)]">
                              {t('orca.peerLink.remoteUnsupportedHint')}
                            </p>
                          )}
                        </div>
                      </div>
                      {!group.isRemote && (
                        <p
                          data-testid="peer-link-wire-hint"
                          className={cn(
                            'text-12',
                            armedSessionId ? 'font-medium text-[var(--status-info)]' : 'text-[var(--text-secondary)]',
                          )}
                        >
                          {wireHintText}
                        </p>
                      )}
                    </div>

                    {group.members.length === 0 ? (
                      <p className="py-6 text-center text-12 text-[var(--text-secondary)]">
                        {t('orca.peerLink.noLocalMembers')}
                      </p>
                    ) : (
                      <div className="peer-link-grid" data-columns={columns}>
                        {group.members.map((member) => {
                          const isOrigin = activeSessionId === member.sessionId;
                          const isLinked = !isOrigin
                            && activeSessionId !== null
                            && member.connectable
                            && isPairActiveInDraft(draft, activeSessionId, member.sessionId);
                          const isHoveredTarget = hoverTargetSessionId === member.sessionId;
                          const wireTargetState = !armedSessionId || !isHoveredTarget
                            ? undefined
                            : hoverTargetKind === 'connectable'
                              ? 'connectable'
                              : hoverTargetKind === 'remote' || hoverTargetKind === 'linked'
                                ? 'blocked'
                                : undefined;
                          const subtitle = member.projectLabel
                            ?? member.disambiguator
                            ?? t('orca.peerLink.noProjectLabel');

                          return (
                            <div key={member.workerId} className="peer-link-cell">
                              <button
                                ref={(node) => {
                                  if (node) cardRefs.current.set(member.sessionId, node);
                                  else cardRefs.current.delete(member.sessionId);
                                }}
                                type="button"
                                data-testid={`peer-link-member-${member.workerId}`}
                                data-peer-session-id={member.sessionId}
                                data-peer-worker-id={member.workerId}
                                data-state={isOrigin ? 'origin' : isLinked ? 'linked' : 'idle'}
                                data-wire-target={wireTargetState}
                                data-unconnectable={!member.connectable ? 'true' : undefined}
                                aria-pressed={isOrigin}
                                onClick={(event) => handleCardClick(member, event)}
                                className="peer-link-card flex w-full min-w-0 flex-col gap-1 rounded-xl border px-3.5 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                              >
                                <div className="flex min-w-0 items-center gap-2 pr-4">
                                  {member.avatar ? (
                                    <BotAvatar bot={member.avatar} size="xs" />
                                  ) : (
                                    <Bot size={15} className="shrink-0" aria-hidden />
                                  )}
                                  <span className="min-w-0 flex-1 truncate text-14 font-semibold">
                                    {member.displayName}
                                  </span>
                                </div>
                                <div className="peer-link-card-sub flex min-w-0 items-center gap-1.5 pr-4 text-12 text-[var(--text-secondary)]">
                                  <Folder size={12} className="shrink-0" aria-hidden />
                                  <span className="min-w-0 flex-1 truncate" title={member.projectPath ?? subtitle}>
                                    {member.hasDuplicateName && member.disambiguator && member.disambiguator !== member.projectLabel
                                      ? `${subtitle} · ${member.disambiguator}`
                                      : subtitle}
                                  </span>
                                </div>
                                {member.worktreeBranch && (
                                  <div className="peer-link-card-sub flex min-w-0 items-center gap-1.5 pr-4 text-11 text-[var(--text-tertiary)]">
                                    <GitBranch size={11} className="shrink-0" aria-hidden />
                                    <span className="min-w-0 flex-1 truncate">{member.worktreeBranch}</span>
                                  </div>
                                )}
                                {!member.connectable && (
                                  <p className="mt-0.5 text-11 text-[var(--text-tertiary)]">
                                    {member.unconnectableReason === 'remote_device'
                                      ? t('orca.peerLink.remoteCardReason')
                                      : t('orca.peerLink.missingSessionReason')}
                                  </p>
                                )}
                              </button>

                              {isOrigin && member.connectable && !disabledExternally && (
                                <button
                                  ref={(node) => {
                                    if (node) portRefs.current.set(member.sessionId, node);
                                    else portRefs.current.delete(member.sessionId);
                                  }}
                                  type="button"
                                  data-testid={`peer-link-port-${member.workerId}`}
                                  data-peer-port={member.sessionId}
                                  aria-label={t('orca.peerLink.startWireAria', { name: formatMemberWithDisambiguator(member) })}
                                  aria-pressed={armedSessionId === member.sessionId}
                                  className="peer-link-port outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                                  onPointerDown={(event) => handlePortPointerDown(member.sessionId, event)}
                                  onClick={(event) => handlePortClick(member.sessionId, event)}
                                >
                                  <Plus size={15} aria-hidden />
                                </button>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {!group.isRemote && (
                      <svg
                        ref={wiresSvgRef}
                        className="peer-link-wires"
                        data-testid="peer-link-wires-svg"
                        aria-hidden={wires.length === 0}
                      >
                        {wires.map((wire) => (
                          <g key={wire.pairKey}>
                            <path
                              d={wire.path}
                              className="peer-link-wire-path"
                              data-hovered={hoveredWireKey === wire.pairKey ? 'true' : undefined}
                            />
                            <path
                              d={wire.path}
                              className="peer-link-wire-hit"
                              data-testid={`peer-link-wire-${wire.pairKey}`}
                              role="button"
                              tabIndex={-1}
                              aria-label={t('orca.peerLink.disconnectWireAria', {
                                memberA: activeMember ? formatMemberWithDisambiguator(activeMember) : '',
                                memberB: memberDisplay(wire.peerSessionId),
                              })}
                              onMouseEnter={() => setHoveredWireKey(wire.pairKey)}
                              onMouseLeave={() => setHoveredWireKey((current) => (current === wire.pairKey ? null : current))}
                              onClick={(event) => {
                                event.stopPropagation();
                                handleAskDisconnect(wire.peerSessionId);
                              }}
                            />
                          </g>
                        ))}
                      </svg>
                    )}
                  </section>
                );
              })}
            </div>
          </div>
        )}
      </div>

      <footer
        className="flex shrink-0 flex-wrap items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--surface)] px-5 py-3"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1.5 text-12">
          {activeMember && (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="font-semibold text-[var(--text-primary)]">
                {formatMemberWithDisambiguator(activeMember)}
              </span>
              <span className="text-[var(--text-secondary)] tabular-nums">
                {t('orca.peerLink.connectedCount', { count: activeConnectedPeers.length })}
              </span>
              {activeConnectedPeers.length > 0 && (
                <span className="text-[var(--text-tertiary)]">{t('orca.peerLink.clickWireToDisconnect')}</span>
              )}
              {activeConnectedPeers.map((peerSessionId) => (
                <button
                  key={peerSessionId}
                  type="button"
                  data-testid={`peer-link-chip-disconnect-${peerSessionId}`}
                  disabled={disabledExternally || saving}
                  onClick={() => handleAskDisconnect(peerSessionId)}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-0.5 text-11 text-[var(--text-secondary)] hover:border-[var(--error-fg)] hover:text-[var(--error-fg)]"
                >
                  <Unlink2 size={11} aria-hidden />
                  <span>{memberDisplay(peerSessionId)}</span>
                </button>
              ))}
            </div>
          )}
          {isDirty && (
            <span className="text-[var(--status-info)] tabular-nums" data-testid="peer-link-draft-summary">
              {t('orca.peerLink.pendingChangesSummary', {
                added: connectCount,
                removed: disconnectCount,
              })}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            type="button"
            size="md"
            variant="secondary"
            data-testid="peer-link-undo"
            disabled={draft.undoStack.length === 0 || saving}
            onClick={() => {
              setDraft((prev) => undoPeerLinkDraft(prev));
              setConflicts([]);
              setSaveError(null);
            }}
          >
            <Undo2 size={14} aria-hidden />
            {t('orca.peerLink.undo')}
          </Button>
          <Button
            type="button"
            size="md"
            variant="secondary"
            data-testid="peer-link-cancel"
            disabled={saving}
            onClick={() => requestLeave(onReturnToTeam)}
          >
            {isDirty ? t('orca.peerLink.cancelEdit') : t('orca.peerLink.backToTeam')}
          </Button>
          <Button
            type="button"
            size="md"
            variant="cta"
            palette="confirmation"
            data-testid="peer-link-save"
            loading={saving}
            disabled={!isDirty || saving || disabledExternally || loading}
            onClick={() => void beginSaveFlow(false)}
          >
            {isDirty
              ? t('orca.peerLink.saveWithCount', { count: deltaChanges.length })
              : t('orca.peerLink.save')}
          </Button>
        </div>
      </footer>

      {armedSessionId && overlayWire && (
        <svg
          className="peer-link-overlay-svg z-modal-popover-nested"
          data-testid="peer-link-following-wire"
          aria-hidden
        >
          <path d={overlayWire.path} className="peer-link-overlay-halo" />
          <path d={overlayWire.path} className="peer-link-overlay-line" />
          <circle cx={overlayWire.endX} cy={overlayWire.endY} r={4.5} className="peer-link-overlay-dot" />
        </svg>
      )}

      <ConfirmDialog
        open={Boolean(pendingDisconnect)}
        onOpenChange={(next) => {
          if (!next) setPendingDisconnect(null);
        }}
        title={t('orca.peerLink.disconnectDialogTitle')}
        description={pendingDisconnect ? [
          t('orca.peerLink.disconnectDialogBody', {
            memberA: memberDisplay(pendingDisconnect.memberASessionId),
            memberB: memberDisplay(pendingDisconnect.memberBSessionId),
          }),
          pendingDisconnect.pendingCount > 0
            ? t('orca.peerLink.disconnectPendingImpact', { count: pendingDisconnect.pendingCount })
            : null,
        ].filter(Boolean).join(' ') : ''}
        cancelText={t('orca.peerLink.keepConnected')}
        confirmText={t('orca.peerLink.confirmDisconnect')}
        confirmVariant="destructive"
        onConfirm={confirmDisconnectInDraft}
      />

      <ConfirmDialog
        open={saveConfirmOpen}
        onOpenChange={(next) => {
          if (!next && !saving && !savingRef.current) {
            setSaveConfirmOpen(false);
            pendingAfterSaveRef.current = null;
          }
        }}
        title={t('orca.peerLink.saveDialogTitle')}
        description={t('orca.peerLink.saveDialogSubtitle')}
        cancelText={t('orca.peerLink.cancelEdit')}
        confirmText={t('orca.peerLink.confirmSave')}
        showCloseButton
        maxWidth={500}
        loading={saving}
        onConfirm={() => void executeSave()}
        content={(
          <div className="space-y-3 text-13" data-testid="peer-link-save-preview">
            <ul className="space-y-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] p-3">
              {deltaChanges.map((change) => (
                <li key={change.pairKey} className="flex items-center justify-between gap-2">
                  <span className="min-w-0 flex-1 truncate font-medium text-[var(--text-primary)]">
                    {`${memberDisplay(change.memberASessionId)} ↔ ${memberDisplay(change.memberBSessionId)}`}
                  </span>
                  <Badge tone={change.action === 'connect' ? 'accent' : 'outline'} className="shrink-0 text-11">
                    {change.action === 'connect'
                      ? t('orca.peerLink.actionConnectBadge')
                      : t('orca.peerLink.actionDisconnectBadge')}
                  </Badge>
                </li>
              ))}
            </ul>

            {disconnectImpacts.length > 0 && (
              <div
                role="status"
                data-testid="peer-link-disconnect-impact-warning"
                className="rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3 text-12 text-[var(--warning-fg)]"
              >
                <p className="font-medium">{t('orca.peerLink.saveImpactHeading')}</p>
                <ul className="mt-1 space-y-0.5">
                  {disconnectImpacts.map((impact) => (
                    <li key={impact.pairKey}>
                      {t('orca.peerLink.saveImpactItem', {
                        memberA: memberDisplay(impact.memberASessionId),
                        memberB: memberDisplay(impact.memberBSessionId),
                        count: impact.pendingCount,
                      })}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <p className="text-12 text-[var(--text-secondary)]">
              {t('orca.peerLink.saveDialogAssurance')}
            </p>
          </div>
        )}
      />

      <ConfirmDialog
        open={Boolean(leaveGuardAction)}
        onOpenChange={(next) => {
          if (!next) setLeaveGuardAction(null);
        }}
        title={t('orca.peerLink.unsavedTitle')}
        description={t('orca.peerLink.unsavedBody', { count: deltaChanges.length })}
        cancelText={t('orca.peerLink.continueEditing')}
        tertiaryText={t('orca.peerLink.discardDraft')}
        confirmText={t('orca.peerLink.saveAndLeave')}
        confirmDisabled={disabledExternally || saving}
        onTertiary={() => {
          const next = leaveGuardAction;
          setLeaveGuardAction(null);
          pendingAfterSaveRef.current = null;
          setDraft(createPeerLinkDraft(latestServerLinks));
          setConflicts([]);
          next?.();
        }}
        onConfirm={() => {
          const next = leaveGuardAction;
          setLeaveGuardAction(null);
          pendingAfterSaveRef.current = next;
          void beginSaveFlow(false);
        }}
      />
    </div>
  );
}
