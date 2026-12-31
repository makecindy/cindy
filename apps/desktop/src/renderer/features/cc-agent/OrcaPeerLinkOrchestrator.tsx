import type {
  OrcaBoardLinkView,
  OrcaBoardLiveQueueOverlay,
  OrcaBoardMessageSummary,
  OrcaBoardPageCursor,
  OrcaBoardPairDisconnectPreview,
  OrcaBoardPairRef,
  OrcaBoardSnapshotResponse,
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
  RotateCcw,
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
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Spinner } from '@/components/ui/spinner';
import { Tip } from '@/components/ui/tooltip';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerPushCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { PlatformGlyph } from '@/features/remote-connection-v2/PlatformGlyph';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import {
  adoptServerLinksKeepingDraftEdits,
  applyPeerLinkChangeToDraft,
  buildDeltaChangeSignature,
  buildDisconnectImpactSignature,
  buildDisconnectImpactsFromPreview,
  buildPairDisconnectImpactFromPreview,
  buildPeerLinkConflictSignature,
  buildPreconditionedLinkChanges,
  classifyPeerLinkSaveChangeKind,
  computeOverrideOwnershipUpgradeChanges,
  computePeerLinkDeltaChanges,
  createPeerLinkDraft,
  detectInvalidDraftEndpoints,
  detectPeerLinkConflicts,
  extractSnapshotScopeIdentity,
  formatMemberWithDisambiguator,
  getPairVisualState,
  groupPeerLinkMembersByDevice,
  hasSnapshotDisconnectPreviewCapability,
  indexLinksByPair,
  isPairActiveInDraft,
  mergePeerLinkChanges,
  mergeSavedServerLinks,
  peerPairKey,
  pruneInvalidDraftChanges,
  pruneLocalStateAfterSave,
  sameSnapshotScopeIdentity,
  shouldAcceptLiveQueueOverlay,
  summarizeMemberPeerRelations,
  undoPeerLinkDraft,
  type LiveQueueVersionToken,
  type OrcaBoardScopeIdentity,
  type PeerDisconnectImpact,
  type PeerLinkChange,
  type PeerLinkConflict,
  type PeerLinkDraftState,
  type PeerLinkMemberInfo,
  type PeerLinkVisualState,
} from './orcaPeerLinkDraft';
import {
  pickClosestWireAtScreenPoint,
  routePreviewPeerWire,
  routeStaticPeerWires,
  type WireBounds,
  type WirePoint,
  type WireRect,
} from './orcaPeerLinkWireRouting';
import './orca-peer-link-orchestrator.css';

const MIN_ZOOM = 0.7;
const MAX_ZOOM = 1.3;
const ZOOM_STEP = 0.1;
const DRAG_THRESHOLD_PX = 8;

interface MeasuredWire {
  pairKey: string;
  peerSessionId: string;
  visualState: Exclude<PeerLinkVisualState, 'none'>;
  path: string;
  points: readonly WirePoint[];
  hitPoints: readonly WirePoint[];
  badgePoint: WirePoint;
}

interface OverlayWireGeometry {
  path: string;
  endX: number;
  endY: number;
}

interface PendingDisconnectPrompt {
  memberASessionId: string;
  memberBSessionId: string;
  impact: PeerDisconnectImpact | null;
  loadingImpact?: boolean;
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

function isFeatureDisabledCode(errorCode: string | undefined): boolean {
  return errorCode === 'FEATURE_DISABLED' || errorCode === 'PEER_COLLAB_DISABLED';
}

function toActiveDisconnectPreviewPairs(
  changes: readonly PeerLinkChange[],
  baselineByPair?: Readonly<Record<string, OrcaBoardLinkView>> | null,
): OrcaBoardPairRef[] {
  const seen = new Set<string>();
  const pairs: OrcaBoardPairRef[] = [];
  for (const change of changes) {
    if (change.action !== 'disconnect') continue;
    if (baselineByPair && baselineByPair[change.pairKey]?.status === 'disconnected') continue;
    if (seen.has(change.pairKey)) continue;
    seen.add(change.pairKey);
    pairs.push({
      memberASessionId: change.memberASessionId,
      memberBSessionId: change.memberBSessionId,
    });
  }
  return pairs;
}

function isSameLinkPrecondition(
  a: OrcaBoardLinkView | undefined,
  b: OrcaBoardLinkView | undefined,
): boolean {
  if (!a || !b) return false;
  return (
    a.status === b.status
    && a.linkEpoch === b.linkEpoch
    && a.decisionSource === b.decisionSource
  );
}

function sameDurableTeamScope(
  a: OrcaBoardScopeIdentity | null,
  b: OrcaBoardScopeIdentity | null,
): boolean {
  if (!a || !b) return false;
  if (a.accountScopeId.trim().length === 0 || b.accountScopeId.trim().length === 0) return false;
  if (a.teamId.trim().length === 0 || b.teamId.trim().length === 0) return false;
  if (!Number.isFinite(a.teamCreatedAt) || a.teamCreatedAt <= 0) return false;
  if (!Number.isFinite(b.teamCreatedAt) || b.teamCreatedAt <= 0) return false;
  return (
    a.accountScopeId === b.accountScopeId
    && a.teamId === b.teamId
    && a.teamCreatedAt === b.teamCreatedAt
  );
}

type WireHoverTargetKind = 'connectable' | 'linked' | 'pending_add' | 'remote' | 'self' | 'lead' | null;

type SaveConfirmOpenerKey = 'save' | 'conflict_override' | 'back' | 'cancel' | null;

type DraftFocusIntent =
  | { kind: 'restore_pending_remove'; peerSessionId: string; prevIndex: number }
  | { kind: 'cancel_pending_add'; prevIndex: number }
  | { kind: 'undo_emptied' };

const NON_BREAKING_COUNT_RE = /(\d+\s*(?:条|條|件|건|个|個|处|處|人)|\b\d+\s+[A-Za-z]+)/g;

function renderNonBreakingCounts(text: string): ReactNode {
  const parts = text.split(NON_BREAKING_COUNT_RE);
  if (parts.length === 1) return text;
  return parts.map((part, idx) => (
    idx % 2 === 1
      ? <span key={idx} className="whitespace-nowrap">{part}</span>
      : part
  ));
}

export function OrcaPeerLinkOrchestrator({
  teamId,
  leadSessionId,
  leadName,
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

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [refreshWarning, setRefreshWarning] = useState<string | null>(null);
  const [disabledExternally, setDisabledExternally] = useState(false);
  const [draft, setDraft] = useState<PeerLinkDraftState>(() => createPeerLinkDraft([]));
  const [latestServerLinks, setLatestServerLinks] = useState<OrcaBoardLinkView[]>([]);
  const [liveQueue, setLiveQueue] = useState<OrcaBoardLiveQueueOverlay | null>(null);
  const [peerMessages, setPeerMessages] = useState<OrcaBoardMessageSummary[]>([]);
  const [disconnectPreviewByPair, setDisconnectPreviewByPair] = useState<
    Record<string, OrcaBoardPairDisconnectPreview> | null
  >(null);
  const [serverPreconditionSupported, setServerPreconditionSupported] = useState(true);
  const [conflicts, setConflicts] = useState<PeerLinkConflict[]>([]);
  const [conflictReverifyNotice, setConflictReverifyNotice] = useState<string | null>(null);
  const [conflictReverifyCount, setConflictReverifyCount] = useState(0);
  const [saving, setSaving] = useState(false);
  const [saveConfirmOpen, setSaveConfirmOpen] = useState(false);
  const [confirmedSaveChanges, setConfirmedSaveChanges] = useState<PeerLinkChange[]>([]);
  const [confirmedOverrideUpgradeKeys, setConfirmedOverrideUpgradeKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [confirmedDisconnectImpacts, setConfirmedDisconnectImpacts] = useState<PeerDisconnectImpact[]>([]);
  const [pendingDisconnect, setPendingDisconnect] = useState<PendingDisconnectPrompt | null>(null);
  const [leaveGuardAction, setLeaveGuardAction] = useState<(() => void) | null>(null);
  const [reloadConfirmOpen, setReloadConfirmOpen] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [stageNaturalSize, setStageNaturalSize] = useState<{ w: number; h: number } | null>(null);

  const [armedSessionId, setArmedSessionId] = useState<string | null>(null);
  const [pointerClient, setPointerClient] = useState<{ x: number; y: number } | null>(null);
  const [hoverTargetSessionId, setHoverTargetSessionId] = useState<string | null>(null);
  const [hoverTargetKind, setHoverTargetKind] = useState<WireHoverTargetKind>(null);
  const [hoveredWirePairKey, setHoveredWirePairKey] = useState<string | null>(null);
  const [ambiguousWireHovered, setAmbiguousWireHovered] = useState(false);
  const [wires, setWires] = useState<MeasuredWire[]>([]);
  const [overlayWire, setOverlayWire] = useState<OverlayWireGeometry | null>(null);

  const shellRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const localBoardRef = useRef<HTMLDivElement | null>(null);
  const wiresSvgRef = useRef<SVGSVGElement | null>(null);
  const cardRefs = useRef(new Map<string, HTMLButtonElement>());
  const portRefs = useRef(new Map<string, HTMLButtonElement>());
  const disconnectChipRefs = useRef(new Map<string, HTMLButtonElement>());
  const restoreChipRefs = useRef(new Map<string, HTMLButtonElement>());
  const cancelAddChipRefs = useRef(new Map<string, HTMLButtonElement>());
  const footerChipsContainerRef = useRef<HTMLDivElement | null>(null);
  const undoButtonRef = useRef<HTMLButtonElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);
  const saveButtonRef = useRef<HTMLButtonElement | null>(null);
  const backButtonRef = useRef<HTMLButtonElement | null>(null);
  const conflictOverrideButtonRef = useRef<HTMLButtonElement | null>(null);
  const draftFocusIntentRef = useRef<DraftFocusIntent | null>(null);
  const dragStateRef = useRef<{ startX: number; startY: number; moved: boolean } | null>(null);
  const lastWirePointerRef = useRef<{ x: number; y: number } | null>(null);
  const disconnectOpenerRef = useRef<{ element: HTMLElement | null; chipIndex: number; peerSessionId: string } | null>(null);
  const saveConfirmOpenerRef = useRef<{ element: HTMLElement | null; key: SaveConfirmOpenerKey } | null>(null);
  const leaveGuardOpenerRef = useRef<HTMLElement | null>(null);
  const reloadConfirmOpenerRef = useRef<HTMLElement | null>(null);
  const suppressNextPortClickSessionRef = useRef<string | null>(null);
  const clearPortClickTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressCardClickUntilRef = useRef(0);
  const mountedRef = useRef(true);
  const snapshotSeqRef = useRef(0);
  const disconnectPreviewReqSeqRef = useRef(0);
  const liveQueueReqSeqRef = useRef(0);
  const liveQueueVersionRef = useRef<LiveQueueVersionToken | null>(null);
  const lastSnapshotLiveQueueSeqRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const commitInFlightRef = useRef(false);
  const suppressBoardEchoRef = useRef(false);
  const trailingRefreshNeededRef = useRef(false);
  const pendingAfterSaveRef = useRef<(() => void) | null>(null);
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const latestServerLinksRef = useRef(latestServerLinks);
  latestServerLinksRef.current = latestServerLinks;
  const liveQueueRef = useRef(liveQueue);
  liveQueueRef.current = liveQueue;
  const peerMessagesRef = useRef(peerMessages);
  peerMessagesRef.current = peerMessages;
  const disconnectPreviewByPairRef = useRef(disconnectPreviewByPair);
  disconnectPreviewByPairRef.current = disconnectPreviewByPair;
  const serverPreconditionSupportedRef = useRef(serverPreconditionSupported);
  serverPreconditionSupportedRef.current = serverPreconditionSupported;
  const writePreconditionRejectedRef = useRef(false);
  const snapshotScopeRef = useRef<OrcaBoardScopeIdentity | null>(null);
  const saveConfirmScopeRef = useRef<OrcaBoardScopeIdentity | null>(null);
  const saveConfirmBaselineRef = useRef<Readonly<Record<string, OrcaBoardLinkView>> | null>(null);
  const saveConfirmPreviewRef = useRef<Readonly<Record<string, OrcaBoardPairDisconnectPreview>> | null>(null);
  const confirmedSaveChangesRef = useRef<PeerLinkChange[]>([]);
  const confirmedOverrideUpgradeKeysRef = useRef<ReadonlySet<string>>(new Set());
  const disabledExternallyRef = useRef(disabledExternally);
  disabledExternallyRef.current = disabledExternally;
  const saveConfirmOpenRef = useRef(saveConfirmOpen);
  saveConfirmOpenRef.current = saveConfirmOpen;
  const pendingDisconnectRef = useRef(pendingDisconnect);
  pendingDisconnectRef.current = pendingDisconnect;
  const saveConfirmDeltaSigRef = useRef('');
  const saveConfirmImpactSigRef = useRef('');
  const conflictsRef = useRef<PeerLinkConflict[]>(conflicts);
  conflictsRef.current = conflicts;
  const overridePressGestureRef = useRef<{
    conflicts: PeerLinkConflict[];
    teamId: string;
    scope: OrcaBoardScopeIdentity | null;
    draftDeltaSig: string;
  } | null>(null);
  const overridePressCleanupRef = useRef<(() => void) | null>(null);
  const saveConfirmPreOverrideRef = useRef<{
    draft: PeerLinkDraftState;
    conflicts: PeerLinkConflict[];
    teamId: string;
    scope: OrcaBoardScopeIdentity | null;
  } | null>(null);
  const pointerClientRef = useRef(pointerClient);
  pointerClientRef.current = pointerClient;
  const hoverTargetSessionIdRef = useRef(hoverTargetSessionId);
  hoverTargetSessionIdRef.current = hoverTargetSessionId;
  const hoverTargetKindRef = useRef(hoverTargetKind);
  hoverTargetKindRef.current = hoverTargetKind;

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
      if (clearPortClickTimerRef.current !== null) {
        clearTimeout(clearPortClickTimerRef.current);
        clearPortClickTimerRef.current = null;
      }
    };
  }, []);

  const deltaChanges = useMemo(() => computePeerLinkDeltaChanges(draft), [draft]);
  const isDirty = deltaChanges.length > 0;
  const invalidDraftChanges = useMemo(
    () => detectInvalidDraftEndpoints(deltaChanges, members),
    [deltaChanges, members],
  );
  const latestServerLinksByPair = useMemo(
    () => indexLinksByPair(latestServerLinks),
    [latestServerLinks],
  );
  const liveDisconnectImpacts = useMemo<PeerDisconnectImpact[]>(
    () => buildDisconnectImpactsFromPreview({
      changes: deltaChanges,
      disconnectPreviewByPair: serverPreconditionSupported ? disconnectPreviewByPair : null,
      latestLinksByPair: latestServerLinksByPair,
    }),
    [deltaChanges, disconnectPreviewByPair, latestServerLinksByPair, serverPreconditionSupported],
  );
  const displayedSaveImpacts = saveConfirmOpen ? confirmedDisconnectImpacts : liveDisconnectImpacts;
  const activeMember = activeSessionId ? memberBySessionId.get(activeSessionId) ?? null : null;
  const activeMemberRelations = useMemo(
    () => (
      activeSessionId
        ? summarizeMemberPeerRelations(draft, activeSessionId, connectableSessionIds)
        : {
            effectivePeers: [] as readonly string[],
            savedPeers: [] as readonly string[],
            pendingAddPeers: [] as readonly string[],
            pendingRemovePeers: [] as readonly string[],
            visibleWirePeers: [] as readonly string[],
          }
    ),
    [activeSessionId, connectableSessionIds, draft],
  );
  const isCompactSmallTeam = useMemo(() => {
    if (deviceGroups.length !== 1) return false;
    const onlyGroup = deviceGroups[0];
    return Boolean(onlyGroup && !onlyGroup.isRemote && onlyGroup.members.length <= 4);
  }, [deviceGroups]);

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
        case 'PRECONDITION_CONFLICT':
          return tr('orca.peerLink.errors.preconditionConflictLink');
        case 'QUEUE_EVIDENCE_UNAVAILABLE':
          return tr('orca.peerLink.errors.queueEvidenceUnavailable');
        default:
          return fallbackMessage || tr('orca.peerLink.errors.saveFailed');
      }
    },
    [],
  );

  const applyLiveQueueIfFresher = useCallback(
    (nextQueue: OrcaBoardLiveQueueOverlay | null | undefined, forceReset = false): boolean => {
      if (forceReset) {
        liveQueueVersionRef.current = null;
        liveQueueRef.current = null;
        setLiveQueue(null);
        return true;
      }
      if (!nextQueue) {
        if (liveQueueVersionRef.current === null) {
          liveQueueRef.current = null;
          setLiveQueue(null);
          return true;
        }
        return false;
      }
      if (!shouldAcceptLiveQueueOverlay(liveQueueVersionRef.current, nextQueue)) {
        return false;
      }
      liveQueueVersionRef.current = {
        hostInstanceId: nextQueue.hostInstanceId,
        syncEpoch: nextQueue.syncEpoch,
        liveQueueSeq: nextQueue.liveQueueSeq,
      };
      liveQueueRef.current = nextQueue;
      setLiveQueue(nextQueue);
      return true;
    },
    [],
  );

  const cancelWire = useCallback(() => {
    dragStateRef.current = null;
    setArmedSessionId(null);
    setPointerClient(null);
    pointerClientRef.current = null;
    setHoverTargetSessionId(null);
    hoverTargetSessionIdRef.current = null;
    setHoverTargetKind(null);
    hoverTargetKindRef.current = null;
    setOverlayWire(null);
  }, []);

  const clearOverridePressGesture = useCallback(() => {
    overridePressCleanupRef.current?.();
    overridePressCleanupRef.current = null;
    overridePressGestureRef.current = null;
  }, []);

  const captureOverridePressGesture = useCallback(
    (buttonTarget?: EventTarget | null) => {
      clearOverridePressGesture();
      if (savingRef.current || disabledExternallyRef.current) return;
      overridePressGestureRef.current = {
        conflicts: conflictsRef.current,
        teamId,
        scope: snapshotScopeRef.current,
        draftDeltaSig: buildDeltaChangeSignature(computePeerLinkDeltaChanges(draftRef.current)),
      };
      if (buttonTarget instanceof Node && typeof window !== 'undefined') {
        const onWindowPointerUp = (ev: PointerEvent) => {
          overridePressCleanupRef.current?.();
          overridePressCleanupRef.current = null;
          if (!(ev.target instanceof Node) || !buttonTarget.contains(ev.target)) {
            overridePressGestureRef.current = null;
          }
        };
        const onWindowPointerCancel = () => {
          clearOverridePressGesture();
        };
        window.addEventListener('pointerup', onWindowPointerUp, true);
        window.addEventListener('pointercancel', onWindowPointerCancel, true);
        overridePressCleanupRef.current = () => {
          window.removeEventListener('pointerup', onWindowPointerUp, true);
          window.removeEventListener('pointercancel', onWindowPointerCancel, true);
        };
      }
    },
    [clearOverridePressGesture, teamId],
  );

  useEffect(() => clearOverridePressGesture, [clearOverridePressGesture, teamId]);

  useEffect(() => {
    if (conflicts.length === 0 || disabledExternally || saving) {
      clearOverridePressGesture();
    }
  }, [clearOverridePressGesture, conflicts.length, disabledExternally, saving]);

  const restorePreOverrideAgainstLatest = useCallback(
    (
      preOverride: {
        draft: PeerLinkDraftState;
        conflicts: PeerLinkConflict[];
        teamId: string;
        scope: OrcaBoardScopeIdentity | null;
      } | null,
      serverLinks: readonly OrcaBoardLinkView[] = latestServerLinksRef.current,
    ) => {
      if (
        !preOverride
        || disabledExternallyRef.current
        || preOverride.teamId !== teamId
        || !sameDurableTeamScope(preOverride.scope, snapshotScopeRef.current)
      ) {
        return null;
      }
      const restored = detectPeerLinkConflicts({
        draft: preOverride.draft,
        latestServerLinks: serverLinks,
      });
      draftRef.current = restored.nonConflictingRebasedDraft;
      setDraft(restored.nonConflictingRebasedDraft);
      conflictsRef.current = restored.conflicts;
      setConflicts(restored.conflicts);
      return restored;
    },
    [teamId],
  );

  const clearSaveConfirmState = useCallback((opts?: { restorePreOverride?: boolean }) => {
    const preOverride = saveConfirmPreOverrideRef.current;
    saveConfirmPreOverrideRef.current = null;
    saveConfirmOpenRef.current = false;
    setSaveConfirmOpen(false);
    confirmedSaveChangesRef.current = [];
    setConfirmedSaveChanges([]);
    confirmedOverrideUpgradeKeysRef.current = new Set();
    setConfirmedOverrideUpgradeKeys(new Set());
    setConfirmedDisconnectImpacts([]);
    saveConfirmDeltaSigRef.current = '';
    saveConfirmImpactSigRef.current = '';
    saveConfirmScopeRef.current = null;
    saveConfirmBaselineRef.current = null;
    saveConfirmPreviewRef.current = null;
    if (opts?.restorePreOverride && preOverride) {
      const restored = restorePreOverrideAgainstLatest(preOverride);
      if (!restored && !disabledExternallyRef.current) {
        const freshDraft = createPeerLinkDraft(latestServerLinksRef.current);
        draftRef.current = freshDraft;
        setDraft(freshDraft);
        conflictsRef.current = [];
        setConflicts([]);
        setConflictReverifyNotice(null);
        setConflictReverifyCount(0);
      }
    }
  }, [restorePreOverrideAgainstLatest]);

  const resetDraftForDurableScopeBoundary = useCallback(
    (latestLinks: readonly OrcaBoardLinkView[]) => {
      cancelWire();
      clearOverridePressGesture();
      clearSaveConfirmState();
      pendingDisconnectRef.current = null;
      setPendingDisconnect(null);
      setLeaveGuardAction(null);
      setReloadConfirmOpen(false);
      pendingAfterSaveRef.current = null;
      const freshDraft = createPeerLinkDraft(latestLinks);
      draftRef.current = freshDraft;
      setDraft(freshDraft);
      conflictsRef.current = [];
      setConflicts([]);
      setConflictReverifyNotice(null);
      setConflictReverifyCount(0);
    },
    [cancelWire, clearOverridePressGesture, clearSaveConfirmState],
  );

  const applyDisabledExternally = useCallback(() => {
    const hadDirtyDraft =
      computePeerLinkDeltaChanges(draftRef.current).length > 0
      || saveConfirmOpenRef.current
      || confirmedSaveChangesRef.current.length > 0;
    const hadInFlightCommit = commitInFlightRef.current;
    snapshotSeqRef.current += 1;
    disconnectPreviewReqSeqRef.current += 1;
    liveQueueReqSeqRef.current += 1;
    commitInFlightRef.current = false;
    savingRef.current = false;
    suppressBoardEchoRef.current = false;
    trailingRefreshNeededRef.current = false;
    applyLiveQueueIfFresher(null, true);
    lastSnapshotLiveQueueSeqRef.current = null;
    cancelWire();
    clearOverridePressGesture();
    setLoading(false);
    setSaving(false);
    disabledExternallyRef.current = true;
    setDisabledExternally(true);
    clearSaveConfirmState();
    pendingDisconnectRef.current = null;
    setPendingDisconnect(null);
    setLeaveGuardAction(null);
    setReloadConfirmOpen(false);
    const clearedDraft = createPeerLinkDraft(latestServerLinksRef.current);
    draftRef.current = clearedDraft;
    setDraft(clearedDraft);
    conflictsRef.current = [];
    setConflicts([]);
    setConflictReverifyNotice(null);
    setConflictReverifyCount(0);
    peerMessagesRef.current = [];
    setPeerMessages([]);
    disconnectPreviewByPairRef.current = null;
    setDisconnectPreviewByPair(null);
    snapshotScopeRef.current = null;
    pendingAfterSaveRef.current = null;
    setRefreshWarning(null);
    const baseMessage = translateRef.current('orca.peerLink.errors.featureDisabled');
    const detailMessage = hadInFlightCommit
      ? translateRef.current('orca.peerLink.errors.featureDisabledCommitPending')
      : hadDirtyDraft
        ? translateRef.current('orca.peerLink.errors.featureDisabledDraftCleared')
        : null;
    setSaveError(detailMessage ? `${baseMessage} ${detailMessage}` : baseMessage);
  }, [applyLiveQueueIfFresher, cancelWire, clearOverridePressGesture, clearSaveConfirmState]);

  const applySnapshotData = useCallback(
    (
      response: OrcaBoardSnapshotResponse,
      resetLiveQueueWhenMissing: boolean,
      mergeDisconnectPreview = false,
    ): boolean => {
      latestServerLinksRef.current = response.links;
      setLatestServerLinks(response.links);
      if (response.liveQueue) {
        applyLiveQueueIfFresher(response.liveQueue);
        lastSnapshotLiveQueueSeqRef.current = response.liveQueue.liveQueueSeq;
      } else if (resetLiveQueueWhenMissing) {
        applyLiveQueueIfFresher(null, true);
        lastSnapshotLiveQueueSeqRef.current = null;
      }
      peerMessagesRef.current = response.messages;
      setPeerMessages(response.messages);
      const nextScope = extractSnapshotScopeIdentity(response);
      const scopeChanged = !sameSnapshotScopeIdentity(snapshotScopeRef.current, nextScope);
      snapshotScopeRef.current = nextScope;
      const readSupported = hasSnapshotDisconnectPreviewCapability({
        response,
        expectedTeamId: teamId,
        expectedLeadSessionId: leadSessionId,
      });
      const supported = readSupported && !writePreconditionRejectedRef.current;
      serverPreconditionSupportedRef.current = supported;
      setServerPreconditionSupported(supported);
      const incomingPreview = supported ? (response.disconnectPreviewByPair ?? null) : null;
      const nextPreview = !supported
        ? null
        : mergeDisconnectPreview && !scopeChanged && disconnectPreviewByPairRef.current
          ? (incomingPreview ? { ...disconnectPreviewByPairRef.current, ...incomingPreview } : disconnectPreviewByPairRef.current)
          : incomingPreview;
      disconnectPreviewByPairRef.current = nextPreview;
      setDisconnectPreviewByPair(nextPreview);
      return supported;
    },
    [applyLiveQueueIfFresher, leadSessionId, teamId],
  );

  const fetchSnapshot = useCallback(async (opts?: {
    beforeCursor?: OrcaBoardPageCursor;
    includeLinks?: boolean;
    includeLiveQueue?: boolean;
    includeDisconnectPreview?: boolean;
    disconnectPreviewPairs?: readonly OrcaBoardPairRef[];
  }) => {
    const api = window.electronAPI?.orcaPeerCollab;
    if (!api?.getBoardSnapshot) {
      return { ok: false as const, errorCode: 'PRECONDITION_FAILED', message: translateRef.current('orca.peerLink.errors.loadFailed') };
    }
    const includeLinks = opts?.includeLinks ?? true;
    const includeDisconnectPreview = opts?.includeDisconnectPreview ?? includeLinks;
    return api.getBoardSnapshot({
      teamId,
      callerSessionId: leadSessionId,
      callerRole: 'lead',
      channelKind: 'peer',
      limit: 100,
      ...(opts?.beforeCursor ? { beforeCursor: opts.beforeCursor } : {}),
      includeLinks,
      includeLiveQueue: opts?.includeLiveQueue ?? true,
      includeDisconnectPreview,
      ...(includeDisconnectPreview && opts?.disconnectPreviewPairs !== undefined
        ? { disconnectPreviewPairs: [...opts.disconnectPreviewPairs] }
        : {}),
    });
  }, [leadSessionId, teamId]);

  const loadInitialLinks = useCallback(async () => {
    const seq = ++snapshotSeqRef.current;
    disconnectPreviewReqSeqRef.current += 1;
    liveQueueReqSeqRef.current += 1;
    commitInFlightRef.current = false;
    savingRef.current = false;
    suppressBoardEchoRef.current = false;
    trailingRefreshNeededRef.current = false;
    const owner = getDataOwnerGeneration();
    setSaving(false);
    setLoading(true);
    setLoadError(null);
    setSaveError(null);
    setRefreshWarning(null);
    conflictsRef.current = [];
    setConflicts([]);
    setConflictReverifyNotice(null);
    setConflictReverifyCount(0);
    setReloadConfirmOpen(false);
    clearOverridePressGesture();
    clearSaveConfirmState();
    const emptyDraft = createPeerLinkDraft([]);
    draftRef.current = emptyDraft;
    setDraft(emptyDraft);
    latestServerLinksRef.current = [];
    setLatestServerLinks([]);
    pendingDisconnectRef.current = null;
    setPendingDisconnect(null);
    pendingAfterSaveRef.current = null;
    disabledExternallyRef.current = false;
    setDisabledExternally(false);
    liveQueueVersionRef.current = null;
    lastSnapshotLiveQueueSeqRef.current = null;
    snapshotScopeRef.current = null;
    disconnectPreviewByPairRef.current = null;
    setDisconnectPreviewByPair(null);
    writePreconditionRejectedRef.current = false;
    serverPreconditionSupportedRef.current = true;
    setServerPreconditionSupported(true);
    try {
      const response = await fetchSnapshot({
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [],
      });
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== snapshotSeqRef.current) return;
      if (!response.ok) {
        if (isFeatureDisabledCode(response.errorCode)) {
          applyDisabledExternally();
          setLoadError(mapBackendError(response.errorCode, response.message));
        } else {
          setLoadError(mapBackendError(response.errorCode, response.message));
        }
        setLoading(false);
        return;
      }
      const nextDraft = createPeerLinkDraft(response.links);
      draftRef.current = nextDraft;
      setDraft(nextDraft);
      const supported = applySnapshotData(response, true);
      if (!supported) {
        setSaveError(translateRef.current('orca.peerLink.errors.preconditionUnsupported'));
      }
      setLoading(false);
    } catch {
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || seq !== snapshotSeqRef.current) return;
      setLoadError(translateRef.current('orca.peerLink.errors.loadFailed'));
      setLoading(false);
    }
  }, [applyDisabledExternally, applySnapshotData, clearOverridePressGesture, clearSaveConfirmState, fetchSnapshot, mapBackendError]);

  useEffect(() => {
    void loadInitialLinks();
  }, [loadInitialLinks]);

  useEffect(() => subscribeDataOwnerGeneration(() => {
    snapshotSeqRef.current += 1;
    disconnectPreviewReqSeqRef.current += 1;
    liveQueueReqSeqRef.current += 1;
    commitInFlightRef.current = false;
    savingRef.current = false;
    suppressBoardEchoRef.current = false;
    trailingRefreshNeededRef.current = false;
    pendingAfterSaveRef.current = null;
    if (!mountedRef.current) return;
    setSaving(false);
    cancelWire();
    clearOverridePressGesture();
    clearSaveConfirmState();
    const emptyDraft = createPeerLinkDraft([]);
    draftRef.current = emptyDraft;
    setDraft(emptyDraft);
    latestServerLinksRef.current = [];
    setLatestServerLinks([]);
    pendingDisconnectRef.current = null;
    setPendingDisconnect(null);
    setLeaveGuardAction(null);
    setReloadConfirmOpen(false);
    conflictsRef.current = [];
    setConflicts([]);
    setConflictReverifyNotice(null);
    setConflictReverifyCount(0);
    setSaveError(null);
    setRefreshWarning(null);
    applyLiveQueueIfFresher(null, true);
    lastSnapshotLiveQueueSeqRef.current = null;
    peerMessagesRef.current = [];
    setPeerMessages([]);
    disconnectPreviewByPairRef.current = null;
    setDisconnectPreviewByPair(null);
    snapshotScopeRef.current = null;
    writePreconditionRejectedRef.current = false;
    serverPreconditionSupportedRef.current = true;
    setServerPreconditionSupported(true);
    void loadInitialLinks();
  }), [applyLiveQueueIfFresher, cancelWire, clearOverridePressGesture, clearSaveConfirmState, loadInitialLinks]);

  const computeConfirmedOverrideUpgradesIfStillMatching = useCallback(
    (latestByPair: Readonly<Record<string, OrcaBoardLinkView>>): PeerLinkChange[] => {
      if (confirmedOverrideUpgradeKeysRef.current.size === 0) return [];
      const confirmedBaseline = saveConfirmBaselineRef.current;
      if (!confirmedBaseline) return [];
      const matching: PeerLinkChange[] = [];
      for (const change of confirmedSaveChangesRef.current) {
        if (!confirmedOverrideUpgradeKeysRef.current.has(change.pairKey)) continue;
        const expected = confirmedBaseline[change.pairKey];
        const actual = latestByPair[change.pairKey];
        if (expected && actual && actual.decisionSource === 'lead' && isSameLinkPrecondition(expected, actual)) {
          matching.push(change);
        }
      }
      return matching;
    },
    [],
  );

  const refreshPendingPromptsAfterPreviewUpdate = useCallback((opts?: { skipPendingDisconnectImpactUpdate?: boolean }) => {
    const latestByPair = indexLinksByPair(latestServerLinksRef.current);
    const activePreview = serverPreconditionSupportedRef.current ? disconnectPreviewByPairRef.current : null;

    const activePendingDisconnect = pendingDisconnectRef.current;
    if (activePendingDisconnect) {
      if (!isPairActiveInDraft(draftRef.current, activePendingDisconnect.memberASessionId, activePendingDisconnect.memberBSessionId)) {
        pendingDisconnectRef.current = null;
        setPendingDisconnect(null);
      } else if (!opts?.skipPendingDisconnectImpactUpdate) {
        const updatedImpact = buildPairDisconnectImpactFromPreview({
          memberASessionId: activePendingDisconnect.memberASessionId,
          memberBSessionId: activePendingDisconnect.memberBSessionId,
          disconnectPreviewByPair: activePreview,
          latestLinksByPair: latestByPair,
        });
        const nextPrompt: PendingDisconnectPrompt = {
          ...activePendingDisconnect,
          impact: updatedImpact,
          loadingImpact: false,
        };
        pendingDisconnectRef.current = nextPrompt;
        setPendingDisconnect(nextPrompt);
      }
    }

    if (saveConfirmOpenRef.current) {
      if (!serverPreconditionSupportedRef.current || !activePreview) {
        clearSaveConfirmState({ restorePreOverride: true });
        pendingAfterSaveRef.current = null;
        setSaveError(
          translateRef.current(
            writePreconditionRejectedRef.current
              ? 'orca.peerLink.errors.preconditionWriteUnverified'
              : 'orca.peerLink.errors.preconditionUnsupported',
          ),
        );
        return;
      }
      if (!sameSnapshotScopeIdentity(saveConfirmScopeRef.current, snapshotScopeRef.current)) {
        clearSaveConfirmState({ restorePreOverride: true });
        pendingAfterSaveRef.current = null;
        setSaveError(translateRef.current('orca.peerLink.errors.confirmLinksChanged'));
        return;
      }
      const nextDelta = mergePeerLinkChanges(
        computePeerLinkDeltaChanges(draftRef.current),
        computeConfirmedOverrideUpgradesIfStillMatching(latestByPair),
      );
      const nextImpacts = buildDisconnectImpactsFromPreview({
        changes: nextDelta,
        disconnectPreviewByPair: activePreview,
        latestLinksByPair: latestByPair,
      });
      const nextDeltaSig = buildDeltaChangeSignature(nextDelta);
      const nextImpactSig = buildDisconnectImpactSignature(nextImpacts);
      const deltaChanged = nextDeltaSig !== saveConfirmDeltaSigRef.current;
      const impactChanged = nextImpactSig !== saveConfirmImpactSigRef.current;
      const incompleteImpact = nextImpacts.find((impact) => impact.incomplete);
      if (
        deltaChanged
        || impactChanged
        || Boolean(incompleteImpact)
      ) {
        clearSaveConfirmState({ restorePreOverride: true });
        pendingAfterSaveRef.current = null;
        setSaveError(
          translateRef.current(
            incompleteImpact?.incompleteReason === 'queue_evidence_unavailable'
              ? 'orca.peerLink.errors.queueEvidenceUnavailable'
              : deltaChanged
                ? 'orca.peerLink.errors.confirmLinksChanged'
                : 'orca.peerLink.errors.confirmImpactChanged',
          ),
        );
      }
    }
  }, [clearSaveConfirmState, computeConfirmedOverrideUpgradesIfStillMatching]);

  const runBackgroundSnapshotRefresh = useCallback(async (owner = getDataOwnerGeneration()) => {
    if (disabledExternallyRef.current || savingRef.current || suppressBoardEchoRef.current) {
      if (!disabledExternallyRef.current) trailingRefreshNeededRef.current = true;
      return;
    }
    const seq = ++snapshotSeqRef.current;
    const bgDisconnectPreviewSeq = pendingDisconnectRef.current ? ++disconnectPreviewReqSeqRef.current : null;
    const previewPairs: OrcaBoardPairRef[] = saveConfirmOpenRef.current
      ? toActiveDisconnectPreviewPairs(
          confirmedSaveChangesRef.current.length > 0
            ? confirmedSaveChangesRef.current
            : computePeerLinkDeltaChanges(draftRef.current),
          saveConfirmBaselineRef.current,
        )
      : pendingDisconnectRef.current
        ? [{
            memberASessionId: pendingDisconnectRef.current.memberASessionId,
            memberBSessionId: pendingDisconnectRef.current.memberBSessionId,
          }]
        : [];
    try {
      const response = await fetchSnapshot({
        includeDisconnectPreview: true,
        disconnectPreviewPairs: previewPairs,
      });
      if (
        !mountedRef.current
        || !isDataOwnerGenerationCurrent(owner)
        || seq !== snapshotSeqRef.current
        || disabledExternallyRef.current
        || savingRef.current
        || suppressBoardEchoRef.current
      ) {
        return;
      }
      if (!response.ok) {
        if (isFeatureDisabledCode(response.errorCode)) {
          applyDisabledExternally();
        } else if (
          bgDisconnectPreviewSeq !== null
          && bgDisconnectPreviewSeq === disconnectPreviewReqSeqRef.current
          && pendingDisconnectRef.current?.loadingImpact
        ) {
          const current = pendingDisconnectRef.current;
          const pairKey = peerPairKey(current.memberASessionId, current.memberBSessionId);
          if (pairKey) {
            const unavailablePrompt: PendingDisconnectPrompt = {
              ...current,
              loadingImpact: false,
              impact: {
                pairKey,
                memberASessionId: current.memberASessionId,
                memberBSessionId: current.memberBSessionId,
                pendingCount: 0,
                consumingCount: 0,
                uncertainCount: 0,
                messageIds: [],
                consumingMessageIds: [],
                uncertainMessageIds: [],
                incomplete: true,
                incompleteReason:
                  response.errorCode === 'QUEUE_EVIDENCE_UNAVAILABLE'
                    ? 'queue_evidence_unavailable'
                    : 'preview_unavailable',
              },
            };
            pendingDisconnectRef.current = unavailablePrompt;
            setPendingDisconnect(unavailablePrompt);
          }
        }
        return;
      }
      const previousScope = snapshotScopeRef.current;
      const hadOpenSaveConfirm = saveConfirmOpenRef.current;
      const previouslySupported = serverPreconditionSupportedRef.current;
      const supported = applySnapshotData(response, false, true);
      setRefreshWarning(null);
      if (!supported) {
        setSaveError(
          translateRef.current(
            writePreconditionRejectedRef.current
              ? 'orca.peerLink.errors.preconditionWriteUnverified'
              : 'orca.peerLink.errors.preconditionUnsupported',
          ),
        );
      } else if (!previouslySupported) {
        setSaveError((prev) => (
          prev === translateRef.current('orca.peerLink.errors.preconditionUnsupported')
          || prev === translateRef.current('orca.peerLink.errors.preconditionWriteUnverified')
            ? null
            : prev
        ));
      }

      if (previousScope !== null && !sameDurableTeamScope(previousScope, snapshotScopeRef.current)) {
        resetDraftForDurableScopeBoundary(response.links);
        if (hadOpenSaveConfirm) {
          setSaveError(translateRef.current('orca.peerLink.errors.confirmLinksChanged'));
        }
        return;
      }

      const { conflicts: detected, nonConflictingRebasedDraft } = detectPeerLinkConflicts({
        draft: draftRef.current,
        latestServerLinks: response.links,
      });
      if (detected.length > 0 && saveConfirmOpenRef.current) {
        const preOverride = saveConfirmPreOverrideRef.current;
        clearSaveConfirmState();
        pendingAfterSaveRef.current = null;
        if (preOverride) {
          const restored = restorePreOverrideAgainstLatest(preOverride, response.links);
          if (!restored) {
            resetDraftForDurableScopeBoundary(response.links);
            setSaveError(translateRef.current('orca.peerLink.errors.confirmLinksChanged'));
            return;
          }
        } else {
          draftRef.current = nonConflictingRebasedDraft;
          setDraft(nonConflictingRebasedDraft);
          conflictsRef.current = detected;
          setConflicts(detected);
        }
        setConflictReverifyNotice(translateRef.current('orca.peerLink.conflictUpdatedReverify'));
        setConflictReverifyCount((count) => count + 1);
        return;
      }
      draftRef.current = nonConflictingRebasedDraft;
      setDraft(nonConflictingRebasedDraft);
      conflictsRef.current = detected;
      setConflicts(detected);
      if (detected.length === 0) {
        setConflictReverifyNotice(null);
      }
      const skipPendingDisconnectImpactUpdate =
        bgDisconnectPreviewSeq === null
          ? pendingDisconnectRef.current !== null
          : bgDisconnectPreviewSeq !== disconnectPreviewReqSeqRef.current;
      refreshPendingPromptsAfterPreviewUpdate({ skipPendingDisconnectImpactUpdate });
    } catch {
      if (
        mountedRef.current
        && isDataOwnerGenerationCurrent(owner)
        && bgDisconnectPreviewSeq !== null
        && bgDisconnectPreviewSeq === disconnectPreviewReqSeqRef.current
        && pendingDisconnectRef.current?.loadingImpact
      ) {
        const current = pendingDisconnectRef.current;
        const pairKey = peerPairKey(current.memberASessionId, current.memberBSessionId);
        if (pairKey) {
          const unavailablePrompt: PendingDisconnectPrompt = {
            ...current,
            loadingImpact: false,
            impact: {
              pairKey,
              memberASessionId: current.memberASessionId,
              memberBSessionId: current.memberBSessionId,
              pendingCount: 0,
              consumingCount: 0,
              uncertainCount: 0,
              messageIds: [],
              consumingMessageIds: [],
              uncertainMessageIds: [],
              incomplete: true,
              incompleteReason: 'preview_unavailable',
            },
          };
          pendingDisconnectRef.current = unavailablePrompt;
          setPendingDisconnect(unavailablePrompt);
        }
      }
      return;
    }
  }, [
    applyDisabledExternally,
    applySnapshotData,
    clearSaveConfirmState,
    fetchSnapshot,
    refreshPendingPromptsAfterPreviewUpdate,
    resetDraftForDurableScopeBoundary,
    restorePreOverrideAgainstLatest,
  ]);

  useEffect(() => {
    const api = window.electronAPI?.orcaPeerCollab;
    if (!api?.onBoardChanged) return;
    const owner = getDataOwnerGeneration();
    const unsubscribe = api.onBoardChanged((event, ownerStamp) => {
      if (!mountedRef.current || !isDataOwnerGenerationCurrent(owner) || !isDataOwnerPushCurrent(ownerStamp)) return;
      if (event.kind === 'disabled') {
        applyDisabledExternally();
        return;
      }
      if (disabledExternallyRef.current) return;
      if (event.teamId && event.teamId !== teamId) return;
      if (savingRef.current || suppressBoardEchoRef.current) {
        trailingRefreshNeededRef.current = true;
        return;
      }
      const hostOrEpochChanged =
        snapshotScopeRef.current !== null
        && event.hostInstanceId !== snapshotScopeRef.current.hostInstanceId;
      if (
        event.kind === 'links_changed'
        || event.kind === 'team_reset'
        || event.kind === 'message_changed'
        || event.kind === 'enabled'
        || hostOrEpochChanged
      ) {
        void runBackgroundSnapshotRefresh(owner);
      } else if (event.kind === 'queue_changed') {
        if (api.getBoardLiveQueue) {
          const queueReqSeq = ++liveQueueReqSeqRef.current;
          void api.getBoardLiveQueue({
            teamId,
            callerSessionId: leadSessionId,
            callerRole: 'lead',
          }).then((res) => {
            if (
              !mountedRef.current
              || !isDataOwnerGenerationCurrent(owner)
              || disabledExternallyRef.current
              || savingRef.current
              || suppressBoardEchoRef.current
              || !res.ok
            ) {
              return;
            }
            if (queueReqSeq < liveQueueReqSeqRef.current && liveQueueVersionRef.current === null) {
              return;
            }
            const accepted = applyLiveQueueIfFresher(res.liveQueue);
            if (
              accepted
              && (
                pendingDisconnectRef.current !== null
                || saveConfirmOpenRef.current
                || !serverPreconditionSupportedRef.current
              )
            ) {
              void runBackgroundSnapshotRefresh(owner);
            }
          }).catch(() => undefined);
        }
      }
    });
    return unsubscribe;
  }, [
    applyDisabledExternally,
    applyLiveQueueIfFresher,
    leadSessionId,
    runBackgroundSnapshotRefresh,
    teamId,
  ]);

  const measureViewportCardsAndBoard = useCallback((): { cards: WireRect[]; boardBounds: WireBounds } | null => {
    const board = localBoardRef.current;
    if (!board) return null;
    const bRect = board.getBoundingClientRect();
    const cards: WireRect[] = [];
    for (const [sessionId, el] of cardRefs.current.entries()) {
      if (!board.contains(el)) continue;
      const r = el.getBoundingClientRect();
      cards.push({ id: sessionId, x: r.left, y: r.top, w: r.width, h: r.height });
    }
    return {
      cards,
      boardBounds: { x: bRect.left, y: bRect.top, w: bRect.width, h: bRect.height },
    };
  }, []);

  const recomputeOverlayWire = useCallback(
    (sourceSessionId: string, clientX: number, clientY: number, hoveredConnectableId: string | null = null) => {
      const portEl = portRefs.current.get(sourceSessionId);
      if (!portEl) {
        setOverlayWire(null);
        return;
      }
      const rect = portEl.getBoundingClientRect();
      const originPortPoint = {
        x: rect.left + rect.width / 2,
        y: rect.top + rect.height / 2,
      };
      const measured = measureViewportCardsAndBoard();
      if (measured && measured.cards.length > 0) {
        const routed = routePreviewPeerWire({
          originId: sourceSessionId,
          originPortPoint,
          pointerPoint: { x: clientX, y: clientY },
          hoveredTargetId: hoveredConnectableId,
          cards: measured.cards,
          boardBounds: measured.boardBounds,
        });
        setOverlayWire({
          path: routed.path,
          endX: routed.endX,
          endY: routed.endY,
        });
        return;
      }
      setOverlayWire({
        path: `M ${originPortPoint.x} ${originPortPoint.y} L ${clientX} ${clientY}`,
        endX: clientX,
        endY: clientY,
      });
    },
    [measureViewportCardsAndBoard],
  );

  const classifyWireTarget = useCallback(
    (sourceSessionId: string, targetSessionId: string): WireHoverTargetKind => {
      if (targetSessionId === sourceSessionId) {
        return 'self';
      }
      const targetMember = memberBySessionId.get(targetSessionId);
      if (!targetMember || !targetMember.connectable) {
        return 'remote';
      }
      const visualState = getPairVisualState(draftRef.current, sourceSessionId, targetSessionId);
      if (visualState === 'saved') {
        return 'linked';
      }
      if (visualState === 'pending_add') {
        return 'pending_add';
      }
      return 'connectable';
    },
    [memberBySessionId],
  );

  const inspectPointTarget = useCallback(
    (clientX: number, clientY: number, sourceSessionId: string) => {
      if (typeof document.elementFromPoint !== 'function') {
        return { sessionId: null, kind: null as WireHoverTargetKind };
      }
      const el = document.elementFromPoint(clientX, clientY);
      if (!el) return { sessionId: null, kind: null as WireHoverTargetKind };
      if (el.closest('[data-peer-lead="true"]')) {
        return { sessionId: null, kind: 'lead' as const };
      }
      const card = el.closest<HTMLElement>('[data-peer-session-id]');
      if (!card) return { sessionId: null, kind: null as WireHoverTargetKind };
      const targetSessionId = card.dataset.peerSessionId ?? null;
      if (!targetSessionId) return { sessionId: null, kind: null as WireHoverTargetKind };
      return {
        sessionId: targetSessionId,
        kind: classifyWireTarget(sourceSessionId, targetSessionId),
      };
    },
    [classifyWireTarget],
  );

  const syncArmedPointerVisuals = useCallback(
    (sourceSessionId: string, clientX: number, clientY: number) => {
      const hit = inspectPointTarget(clientX, clientY, sourceSessionId);
      hoverTargetSessionIdRef.current = hit.sessionId;
      hoverTargetKindRef.current = hit.kind;
      setHoverTargetSessionId(hit.sessionId);
      setHoverTargetKind(hit.kind);
      recomputeOverlayWire(
        sourceSessionId,
        clientX,
        clientY,
        hit.kind === 'connectable' ? hit.sessionId : null,
      );
      return hit;
    },
    [inspectPointTarget, recomputeOverlayWire],
  );

  const reconcileDraftConflictsAfterLocalEdit = useCallback((editedDraft: PeerLinkDraftState) => {
    const { conflicts: remainingConflicts, nonConflictingRebasedDraft } = detectPeerLinkConflicts({
      draft: editedDraft,
      latestServerLinks: latestServerLinksRef.current,
    });
    draftRef.current = nonConflictingRebasedDraft;
    setDraft(nonConflictingRebasedDraft);
    conflictsRef.current = remainingConflicts;
    setConflicts(remainingConflicts);
    if (remainingConflicts.length === 0) {
      setConflictReverifyNotice(null);
    }
  }, []);

  const completeWireToTarget = useCallback(
    (sourceSessionId: string, targetSessionId: string) => {
      if (disabledExternallyRef.current || savingRef.current) {
        cancelWire();
        return;
      }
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
      const existingVisualState = getPairVisualState(draftRef.current, sourceSessionId, targetSessionId);
      if (existingVisualState === 'saved') {
        toast.info(t('orca.peerLink.alreadyConnectedToast'));
        cancelWire();
        return;
      }
      if (existingVisualState === 'pending_add') {
        toast.info(t('orca.peerLink.alreadyPendingAddToast'));
        cancelWire();
        return;
      }
      const nextDraft = applyPeerLinkChangeToDraft(draftRef.current, sourceSessionId, targetSessionId, 'connect').draft;
      setSaveError(null);
      reconcileDraftConflictsAfterLocalEdit(nextDraft);
      cancelWire();
    },
    [cancelWire, memberBySessionId, reconcileDraftConflictsAfterLocalEdit, t],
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
      const nextPt = { x: event.clientX, y: event.clientY };
      pointerClientRef.current = nextPt;
      setPointerClient(nextPt);
      syncArmedPointerVisuals(armedSessionId, event.clientX, event.clientY);
    };
    const onPointerUp = (event: PointerEvent) => {
      const drag = dragStateRef.current;
      if (!drag) return;
      dragStateRef.current = null;
      if (drag.moved) {
        suppressCardClickUntilRef.current = performance.now() + 260;
        suppressNextPortClickSessionRef.current = null;
        const hit = inspectPointTarget(event.clientX, event.clientY, armedSessionId);
        if (
          hit.sessionId
          && (
            hit.kind === 'connectable'
            || hit.kind === 'linked'
            || hit.kind === 'pending_add'
            || hit.kind === 'remote'
          )
        ) {
          completeWireToTarget(armedSessionId, hit.sessionId);
        } else {
          cancelWire();
        }
      } else if (suppressNextPortClickSessionRef.current !== null) {
        if (clearPortClickTimerRef.current !== null) {
          clearTimeout(clearPortClickTimerRef.current);
        }
        clearPortClickTimerRef.current = setTimeout(() => {
          suppressNextPortClickSessionRef.current = null;
          clearPortClickTimerRef.current = null;
        }, 0);
      }
    };
    const onPointerCancel = () => {
      suppressNextPortClickSessionRef.current = null;
      cancelWire();
    };
    const onBlur = () => {
      suppressNextPortClickSessionRef.current = null;
      cancelWire();
    };
    const onSync = () => {
      const pt = pointerClientRef.current;
      if (pt) {
        syncArmedPointerVisuals(armedSessionId, pt.x, pt.y);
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
  }, [armedSessionId, cancelWire, completeWireToTarget, inspectPointTarget, syncArmedPointerVisuals, t]);

  useEffect(() => {
    if (!armedSessionId) return;
    const pt = pointerClientRef.current;
    if (!pt) return;
    syncArmedPointerVisuals(armedSessionId, pt.x, pt.y);
  }, [armedSessionId, syncArmedPointerVisuals, zoom]);

  const measureStaticWires = useCallback(() => {
    const svg = wiresSvgRef.current;
    const board = localBoardRef.current;
    if (!svg || !board || !activeSessionId) {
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
    const cards: WireRect[] = [];
    for (const [sessionId, el] of cardRefs.current.entries()) {
      if (!board.contains(el)) continue;
      cards.push({ id: sessionId, ...toLocal(el) });
    }
    const boardBounds: WireBounds = {
      x: 0,
      y: 0,
      w: svgRect.width / zoom,
      h: svgRect.height / zoom,
    };
    const routed = routeStaticPeerWires({
      originId: activeSessionId,
      peerIds: activeMemberRelations.visibleWirePeers,
      cards,
      boardBounds,
    });
    const nextWires: MeasuredWire[] = [];
    for (const peerSessionId of activeMemberRelations.visibleWirePeers) {
      const key = peerPairKey(activeSessionId, peerSessionId);
      const wire = routed.get(peerSessionId);
      const visualState = getPairVisualState(draft, activeSessionId, peerSessionId);
      if (!key || !wire || visualState === 'none') continue;
      nextWires.push({
        pairKey: key,
        peerSessionId,
        visualState,
        path: wire.path,
        points: wire.points,
        hitPoints: wire.hitPoints,
        badgePoint: wire.badgePoint,
      });
    }
    setWires(nextWires);
  }, [activeMemberRelations.visibleWirePeers, activeSessionId, draft, zoom]);

  useEffect(() => {
    setHoveredWirePairKey(null);
    setAmbiguousWireHovered(false);
  }, [activeSessionId, armedSessionId]);

  const measureStageNaturalSize = useCallback(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const w = stage.offsetWidth;
    const h = stage.offsetHeight;
    if (w <= 0 || h <= 0) return;
    setStageNaturalSize((prev) => (prev && prev.w === w && prev.h === h ? prev : { w, h }));
  }, []);

  useLayoutEffect(() => {
    measureStageNaturalSize();
    measureStaticWires();
  }, [measureStageNaturalSize, measureStaticWires, members, loading]);

  useEffect(() => {
    const board = localBoardRef.current;
    const stage = stageRef.current;
    const onResize = () => {
      measureStageNaturalSize();
      measureStaticWires();
    };
    if ((!board && !stage) || typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', onResize);
      return () => window.removeEventListener('resize', onResize);
    }
    const observer = new ResizeObserver(onResize);
    if (board) observer.observe(board);
    if (stage) observer.observe(stage);
    window.addEventListener('resize', onResize);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', onResize);
    };
  }, [measureStageNaturalSize, measureStaticWires]);

  const requestLeave = useCallback(
    (action: () => void, triggerElement?: HTMLElement | null) => {
      if (saving) return;
      if (armedSessionId) cancelWire();
      if (isDirty) {
        leaveGuardOpenerRef.current =
          triggerElement ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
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
      if (reloadConfirmOpen) {
        setReloadConfirmOpen(false);
        return true;
      }
      if (pendingDisconnect) {
        disconnectPreviewReqSeqRef.current += 1;
        pendingDisconnectRef.current = null;
        setPendingDisconnect(null);
        return true;
      }
      if (saveConfirmOpen) {
        if (!saving && !savingRef.current) {
          clearSaveConfirmState({ restorePreOverride: true });
          pendingAfterSaveRef.current = null;
        }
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
  }, [
    armedSessionId,
    cancelWire,
    clearSaveConfirmState,
    isDirty,
    leaveGuardAction,
    onCloseDialog,
    onEscapeInterceptorChange,
    pendingDisconnect,
    reloadConfirmOpen,
    saveConfirmOpen,
    saving,
  ]);

  useEffect(() => {
    onCloseGuardChange?.((afterLeave) => requestLeave(afterLeave));
    return () => onCloseGuardChange?.(null);
  }, [onCloseGuardChange, requestLeave]);

  const handlePortPointerDown = (sessionId: string, event: ReactPointerEvent<HTMLButtonElement>) => {
    if ((event.button ?? 0) !== 0 || disabledExternally || saving) return;
    event.stopPropagation();
    event.preventDefault();
    if (clearPortClickTimerRef.current !== null) {
      clearTimeout(clearPortClickTimerRef.current);
      clearPortClickTimerRef.current = null;
    }
    suppressNextPortClickSessionRef.current = sessionId;
    if (armedSessionId === sessionId) {
      cancelWire();
      return;
    }
    dragStateRef.current = { startX: event.clientX, startY: event.clientY, moved: false };
    setArmedSessionId(sessionId);
    const pt = { x: event.clientX, y: event.clientY };
    pointerClientRef.current = pt;
    setPointerClient(pt);
    hoverTargetSessionIdRef.current = null;
    hoverTargetKindRef.current = null;
    setHoverTargetSessionId(null);
    setHoverTargetKind(null);
    recomputeOverlayWire(sessionId, event.clientX, event.clientY, null);
  };

  const handlePortClick = (sessionId: string, event: React.MouseEvent<HTMLButtonElement>) => {
    event.stopPropagation();
    if (suppressNextPortClickSessionRef.current === sessionId) {
      suppressNextPortClickSessionRef.current = null;
      return;
    }
    suppressNextPortClickSessionRef.current = null;
    if (armedSessionId === sessionId) {
      cancelWire();
      return;
    }
    if (disabledExternally || saving) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    setArmedSessionId(sessionId);
    const pt = { x: cx, y: cy };
    pointerClientRef.current = pt;
    setPointerClient(pt);
    recomputeOverlayWire(sessionId, cx, cy, null);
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

  const pickWireAt = (clientX: number, clientY: number) => {
    const rect = wiresSvgRef.current?.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      return null;
    }
    return pickClosestWireAtScreenPoint({
      wires,
      clientX,
      clientY,
      svgRect: rect,
      scaleX: zoom,
      scaleY: zoom,
    });
  };

  const syncStaticWireHover = () => {
    const pt = lastWirePointerRef.current;
    if (!pt || armedSessionId || pendingDisconnectRef.current || saveConfirmOpenRef.current) {
      setHoveredWirePairKey(null);
      setAmbiguousWireHovered(false);
      return;
    }
    if (typeof document.elementFromPoint === 'function') {
      const topEl = document.elementFromPoint(pt.x, pt.y);
      if (topEl && !topEl.closest('.peer-link-wire-hit')) {
        setHoveredWirePairKey(null);
        setAmbiguousWireHovered(false);
        return;
      }
    }
    const picked = pickWireAt(pt.x, pt.y);
    if (!picked || picked.kind === 'none') {
      setHoveredWirePairKey(null);
      setAmbiguousWireHovered(false);
    } else if (picked.kind === 'hit') {
      setHoveredWirePairKey(picked.wire.pairKey);
      setAmbiguousWireHovered(false);
    } else {
      setHoveredWirePairKey(null);
      setAmbiguousWireHovered(true);
    }
  };
  const syncStaticWireHoverRef = useRef(syncStaticWireHover);
  syncStaticWireHoverRef.current = syncStaticWireHover;

  useEffect(() => {
    syncStaticWireHoverRef.current();
  }, [wires, zoom, armedSessionId]);

  useEffect(() => {
    const onViewportGeometryChange = () => {
      syncStaticWireHoverRef.current();
    };
    window.addEventListener('scroll', onViewportGeometryChange, true);
    window.addEventListener('resize', onViewportGeometryChange);
    return () => {
      window.removeEventListener('scroll', onViewportGeometryChange, true);
      window.removeEventListener('resize', onViewportGeometryChange);
    };
  }, []);

  const getOrderedEnabledFooterChips = useCallback((): HTMLButtonElement[] => {
    const ordered: HTMLButtonElement[] = [];
    for (const peerId of activeMemberRelations.savedPeers) {
      const btn = disconnectChipRefs.current.get(peerId);
      if (btn?.isConnected && !btn.disabled) ordered.push(btn);
    }
    for (const peerId of activeMemberRelations.pendingRemovePeers) {
      const btn = restoreChipRefs.current.get(peerId);
      if (btn?.isConnected && !btn.disabled) ordered.push(btn);
    }
    for (const peerId of activeMemberRelations.pendingAddPeers) {
      const btn = cancelAddChipRefs.current.get(peerId);
      if (btn?.isConnected && !btn.disabled) ordered.push(btn);
    }
    return ordered;
  }, [activeMemberRelations]);

  useEffect(() => {
    const intent = draftFocusIntentRef.current;
    if (!intent) return;
    draftFocusIntentRef.current = null;
    if (intent.kind === 'undo_emptied') {
      if (draft.undoStack.length > 0 && undoButtonRef.current?.isConnected && !undoButtonRef.current.disabled) {
        return;
      }
      const activeCard = activeSessionId ? cardRefs.current.get(activeSessionId) : null;
      if (activeCard?.isConnected && !activeCard.disabled) {
        activeCard.focus({ preventScroll: true });
      }
      return;
    }
    if (intent.kind === 'restore_pending_remove') {
      const sameMemberChip = disconnectChipRefs.current.get(intent.peerSessionId);
      if (sameMemberChip?.isConnected && !sameMemberChip.disabled) {
        sameMemberChip.focus({ preventScroll: true });
        return;
      }
      const chips = getOrderedEnabledFooterChips();
      const nearest = chips.length > 0
        ? chips[Math.max(0, Math.min(intent.prevIndex, chips.length - 1))]
        : null;
      const fallback = nearest ?? (activeSessionId ? cardRefs.current.get(activeSessionId) : null);
      if (fallback?.isConnected && !fallback.disabled) {
        fallback.focus({ preventScroll: true });
      }
      return;
    }
    const chips = getOrderedEnabledFooterChips();
    const nearest = chips.length > 0
      ? chips[Math.max(0, Math.min(intent.prevIndex, chips.length - 1))]
      : null;
    const fallback = nearest ?? (activeSessionId ? cardRefs.current.get(activeSessionId) : null);
    if (fallback?.isConnected && !fallback.disabled) {
      fallback.focus({ preventScroll: true });
    }
  }, [activeSessionId, draft, disabledExternally, saving, getOrderedEnabledFooterChips]);

  const handleCancelPendingAdd = (peerSessionId: string) => {
    if (!activeSessionId || armedSessionId || disabledExternally || saving) return;
    if (getPairVisualState(draftRef.current, activeSessionId, peerSessionId) !== 'pending_add') return;
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && footerChipsContainerRef.current?.contains(activeEl)) {
      const chips = getOrderedEnabledFooterChips();
      const btn = cancelAddChipRefs.current.get(peerSessionId);
      const prevIndex = btn ? chips.indexOf(btn) : chips.length - 1;
      draftFocusIntentRef.current = {
        kind: 'cancel_pending_add',
        prevIndex: prevIndex >= 0 ? prevIndex : Math.max(0, chips.length - 1),
      };
    }
    const nextDraft = applyPeerLinkChangeToDraft(draftRef.current, activeSessionId, peerSessionId, 'disconnect').draft;
    reconcileDraftConflictsAfterLocalEdit(nextDraft);
    setSaveError(null);
  };

  const handleRestorePendingRemove = (peerSessionId: string) => {
    if (!activeSessionId || armedSessionId || disabledExternally || saving) return;
    if (getPairVisualState(draftRef.current, activeSessionId, peerSessionId) !== 'pending_remove') return;
    const activeEl = document.activeElement;
    if (activeEl instanceof HTMLElement && footerChipsContainerRef.current?.contains(activeEl)) {
      const chips = getOrderedEnabledFooterChips();
      const btn = restoreChipRefs.current.get(peerSessionId);
      const prevIndex = btn ? chips.indexOf(btn) : 0;
      draftFocusIntentRef.current = {
        kind: 'restore_pending_remove',
        peerSessionId,
        prevIndex: prevIndex >= 0 ? prevIndex : 0,
      };
    }
    const nextDraft = applyPeerLinkChangeToDraft(draftRef.current, activeSessionId, peerSessionId, 'connect').draft;
    reconcileDraftConflictsAfterLocalEdit(nextDraft);
    setSaveError(null);
  };

  const handleAskDisconnect = (peerSessionId: string, triggerElement?: HTMLElement | null) => {
    if (!activeSessionId || armedSessionId || disabledExternally || saving) return;
    if (getPairVisualState(draftRef.current, activeSessionId, peerSessionId) !== 'saved') return;
    const activeEl =
      triggerElement ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const chipIndex = activeMemberRelations.savedPeers.indexOf(peerSessionId);
    disconnectOpenerRef.current = {
      element: activeEl,
      chipIndex: chipIndex >= 0 ? chipIndex : 0,
      peerSessionId,
    };
    const memberA = activeSessionId;
    const memberB = peerSessionId;
    const pairKey = peerPairKey(memberA, memberB);
    const latestByPair = indexLinksByPair(latestServerLinksRef.current);
    const activePreview = serverPreconditionSupportedRef.current ? disconnectPreviewByPairRef.current : null;
    const needsSinglePairFetch = Boolean(
      pairKey
      && latestByPair[pairKey]?.status === 'active'
      && serverPreconditionSupportedRef.current,
    );
    const initialImpact =
      needsSinglePairFetch
        ? null
        : buildPairDisconnectImpactFromPreview({
            memberASessionId: memberA,
            memberBSessionId: memberB,
            disconnectPreviewByPair: activePreview,
            latestLinksByPair: latestByPair,
          });
    const previewReqSeq = ++disconnectPreviewReqSeqRef.current;
    const prompt: PendingDisconnectPrompt = {
      memberASessionId: memberA,
      memberBSessionId: memberB,
      impact: initialImpact,
      loadingImpact: needsSinglePairFetch,
    };
    pendingDisconnectRef.current = prompt;
    setPendingDisconnect(prompt);

    if (
      !savingRef.current
      && !suppressBoardEchoRef.current
      && needsSinglePairFetch
    ) {
      const owner = getDataOwnerGeneration();
      const seq = snapshotSeqRef.current;
      const setUnavailableOnPrompt = (reason: 'queue_evidence_unavailable' | 'preview_unavailable') => {
        const current = pendingDisconnectRef.current;
        if (
          current
          && current.memberASessionId === memberA
          && current.memberBSessionId === memberB
          && pairKey
        ) {
          const unavailablePrompt: PendingDisconnectPrompt = {
            ...current,
            loadingImpact: false,
            impact: {
              pairKey,
              memberASessionId: memberA,
              memberBSessionId: memberB,
              pendingCount: 0,
              consumingCount: 0,
              uncertainCount: 0,
              messageIds: [],
              consumingMessageIds: [],
              uncertainMessageIds: [],
              incomplete: true,
              incompleteReason: reason,
            },
          };
          pendingDisconnectRef.current = unavailablePrompt;
          setPendingDisconnect(unavailablePrompt);
        }
      };
      void fetchSnapshot({
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [{ memberASessionId: memberA, memberBSessionId: memberB }],
      }).then((response) => {
        if (
          !mountedRef.current
          || !isDataOwnerGenerationCurrent(owner)
          || seq !== snapshotSeqRef.current
          || previewReqSeq !== disconnectPreviewReqSeqRef.current
          || disabledExternallyRef.current
          || savingRef.current
        ) {
          return;
        }
        if (!response.ok) {
          if (isFeatureDisabledCode(response.errorCode)) {
            applyDisabledExternally();
            return;
          }
          setUnavailableOnPrompt(
            response.errorCode === 'QUEUE_EVIDENCE_UNAVAILABLE'
              ? 'queue_evidence_unavailable'
              : 'preview_unavailable',
          );
          return;
        }
        const previousScope = snapshotScopeRef.current;
        const supported = applySnapshotData(response, false, true);
        if (previousScope !== null && !sameDurableTeamScope(previousScope, snapshotScopeRef.current)) {
          resetDraftForDurableScopeBoundary(response.links);
          return;
        }
        const current = pendingDisconnectRef.current;
        if (
          current
          && current.memberASessionId === memberA
          && current.memberBSessionId === memberB
        ) {
          const refreshedImpact = buildPairDisconnectImpactFromPreview({
            memberASessionId: memberA,
            memberBSessionId: memberB,
            disconnectPreviewByPair: supported ? (disconnectPreviewByPairRef.current ?? null) : null,
            latestLinksByPair: indexLinksByPair(response.links),
          });
          const nextPrompt: PendingDisconnectPrompt = {
            ...current,
            impact: refreshedImpact,
            loadingImpact: false,
          };
          pendingDisconnectRef.current = nextPrompt;
          setPendingDisconnect(nextPrompt);
        }
      }).catch(() => {
        if (
          !mountedRef.current
          || !isDataOwnerGenerationCurrent(owner)
          || seq !== snapshotSeqRef.current
          || previewReqSeq !== disconnectPreviewReqSeqRef.current
          || disabledExternallyRef.current
          || savingRef.current
        ) {
          return;
        }
        setUnavailableOnPrompt('preview_unavailable');
      });
    }
  };

  const confirmDisconnectInDraft = () => {
    const current = pendingDisconnectRef.current;
    disconnectPreviewReqSeqRef.current += 1;
    if (!current || disabledExternallyRef.current || savingRef.current) {
      pendingDisconnectRef.current = null;
      setPendingDisconnect(null);
      return;
    }
    const { memberASessionId, memberBSessionId } = current;
    const nextDraft = applyPeerLinkChangeToDraft(draftRef.current, memberASessionId, memberBSessionId, 'disconnect').draft;
    pendingDisconnectRef.current = null;
    setPendingDisconnect(null);
    setSaveError(null);
    reconcileDraftConflictsAfterLocalEdit(nextDraft);
  };

  const handlePruneInvalidDraft = useCallback(() => {
    const { draft: prunedDraft } = pruneInvalidDraftChanges(draftRef.current, members);
    setSaveError(null);
    reconcileDraftConflictsAfterLocalEdit(prunedDraft);
  }, [members, reconcileDraftConflictsAfterLocalEdit]);

  const handleRequestReloadLatest = useCallback((triggerElement?: HTMLElement | null) => {
    pendingAfterSaveRef.current = null;
    if (isDirty && !disabledExternallyRef.current) {
      reloadConfirmOpenerRef.current =
        triggerElement ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      setReloadConfirmOpen(true);
      return;
    }
    void loadInitialLinks();
  }, [isDirty, loadInitialLinks]);

  const beginSaveFlow = useCallback(async (
    allowOverrideConflicts = false,
    pressedGesture: {
      conflicts: PeerLinkConflict[];
      teamId: string;
      scope: OrcaBoardScopeIdentity | null;
      draftDeltaSig: string;
    } | null = null,
    triggerElement?: HTMLElement | null,
  ) => {
    if (disabledExternallyRef.current || savingRef.current) return;
    const openerEl =
      triggerElement ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    const openerKey: SaveConfirmOpenerKey =
      allowOverrideConflicts || openerEl === conflictOverrideButtonRef.current
        ? 'conflict_override'
        : openerEl === saveButtonRef.current
          ? 'save'
          : openerEl === cancelButtonRef.current
            ? 'cancel'
            : openerEl === backButtonRef.current
              ? 'back'
              : null;
    saveConfirmOpenerRef.current = {
      element: openerEl,
      key: openerKey,
    };
    if (armedSessionId) cancelWire();
    const currentDelta = computePeerLinkDeltaChanges(draftRef.current);
    if (currentDelta.length === 0) {
      pendingAfterSaveRef.current = null;
      return;
    }
    const invalidChanges = detectInvalidDraftEndpoints(currentDelta, members);
    if (invalidChanges.length > 0) {
      pendingAfterSaveRef.current = null;
      setSaveError(translateRef.current('orca.peerLink.errors.invalidMember'));
      return;
    }
    const presentedTeamId = teamId;
    const presentedScope = snapshotScopeRef.current;
    const presentedDraftDeltaSig = buildDeltaChangeSignature(currentDelta);
    const validPressedGesture =
      pressedGesture
      && pressedGesture.teamId === presentedTeamId
      && sameSnapshotScopeIdentity(pressedGesture.scope, presentedScope)
      && pressedGesture.draftDeltaSig === presentedDraftDeltaSig
        ? pressedGesture
        : null;
    const presentedConflicts = validPressedGesture ? validPressedGesture.conflicts : conflictsRef.current;
    const presentedConflictSig = buildPeerLinkConflictSignature(presentedConflicts);
    setSaveError(null);
    setRefreshWarning(null);
    setConflictReverifyNotice(null);
    const owner = getDataOwnerGeneration();
    const seq = ++snapshotSeqRef.current;
    disconnectPreviewReqSeqRef.current += 1;
    savingRef.current = true;
    trailingRefreshNeededRef.current = false;
    setSaving(true);
    let leftView = false;
    try {
      const disconnectPreviewPairs = toActiveDisconnectPreviewPairs(currentDelta);
      const fresh = await fetchSnapshot({
        includeDisconnectPreview: true,
        disconnectPreviewPairs,
      });
      if (
        !mountedRef.current
        || !isDataOwnerGenerationCurrent(owner)
        || seq !== snapshotSeqRef.current
        || disabledExternallyRef.current
      ) {
        return;
      }
      if (!fresh.ok) {
        pendingAfterSaveRef.current = null;
        if (isFeatureDisabledCode(fresh.errorCode)) {
          applyDisabledExternally();
        } else {
          setSaveError(mapBackendError(fresh.errorCode, fresh.message));
        }
        return;
      }

      const supported = applySnapshotData(fresh, true);
      if (presentedScope !== null && !sameDurableTeamScope(presentedScope, snapshotScopeRef.current)) {
        resetDraftForDurableScopeBoundary(fresh.links);
        setSaveError(translateRef.current('orca.peerLink.errors.confirmLinksChanged'));
        return;
      }
      const { conflicts: detected, nonConflictingRebasedDraft } = detectPeerLinkConflicts({
        draft: draftRef.current,
        latestServerLinks: fresh.links,
      });

      if (!supported || !fresh.disconnectPreviewByPair) {
        draftRef.current = nonConflictingRebasedDraft;
        setDraft(nonConflictingRebasedDraft);
        conflictsRef.current = detected;
        setConflicts(detected);
        pendingAfterSaveRef.current = null;
        setSaveError(
          translateRef.current(
            writePreconditionRejectedRef.current
              ? 'orca.peerLink.errors.preconditionWriteUnverified'
              : 'orca.peerLink.errors.preconditionUnsupported',
          ),
        );
        return;
      }

      let preparedDraft = nonConflictingRebasedDraft;
      let overrideUpgradeChanges: PeerLinkChange[] = [];
      let preOverrideSnapshot: {
        draft: PeerLinkDraftState;
        conflicts: PeerLinkConflict[];
        teamId: string;
        scope: OrcaBoardScopeIdentity | null;
      } | null = null;
      if (allowOverrideConflicts) {
        const latestConflictSig = buildPeerLinkConflictSignature(detected);
        const currentDraftDeltaSig = buildDeltaChangeSignature(computePeerLinkDeltaChanges(draftRef.current));
        const presentedMatchesLatest =
          (pressedGesture === null || validPressedGesture !== null)
          && presentedConflicts.length > 0
          && presentedTeamId === teamId
          && sameSnapshotScopeIdentity(presentedScope, snapshotScopeRef.current)
          && currentDraftDeltaSig === presentedDraftDeltaSig
          && latestConflictSig === presentedConflictSig;
        if (detected.length > 0 && !presentedMatchesLatest) {
          draftRef.current = nonConflictingRebasedDraft;
          setDraft(nonConflictingRebasedDraft);
          conflictsRef.current = detected;
          setConflicts(detected);
          const reverifyText = translateRef.current('orca.peerLink.conflictUpdatedReverify');
          setConflictReverifyNotice(reverifyText);
          setConflictReverifyCount((count) => count + 1);
          toast.info(reverifyText);
          pendingAfterSaveRef.current = null;
          return;
        }
        preOverrideSnapshot = detected.length > 0
          ? {
              draft: nonConflictingRebasedDraft,
              conflicts: detected,
              teamId,
              scope: snapshotScopeRef.current,
            }
          : null;
        overrideUpgradeChanges = computeOverrideOwnershipUpgradeChanges({
          conflicts: detected,
          latestServerLinks: fresh.links,
        });
        preparedDraft = adoptServerLinksKeepingDraftEdits(draftRef.current, fresh.links);
        draftRef.current = preparedDraft;
        setDraft(preparedDraft);
        conflictsRef.current = [];
        setConflicts([]);
        setConflictReverifyNotice(null);
      } else {
        draftRef.current = nonConflictingRebasedDraft;
        setDraft(nonConflictingRebasedDraft);
        if (detected.length > 0) {
          conflictsRef.current = detected;
          setConflicts(detected);
          setConflictReverifyNotice(null);
          pendingAfterSaveRef.current = null;
          return;
        }
        conflictsRef.current = [];
        setConflicts([]);
        setConflictReverifyNotice(null);
      }

      const remainingDelta = mergePeerLinkChanges(
        computePeerLinkDeltaChanges(preparedDraft),
        overrideUpgradeChanges,
      );
      if (remainingDelta.length === 0) {
        toast.info(translateRef.current('orca.peerLink.alreadySynced'));
        const afterSave = pendingAfterSaveRef.current;
        pendingAfterSaveRef.current = null;
        if (afterSave) {
          leftView = true;
          afterSave();
        }
        return;
      }

      const impacts = buildDisconnectImpactsFromPreview({
        changes: remainingDelta,
        disconnectPreviewByPair: fresh.disconnectPreviewByPair,
        latestLinksByPair: indexLinksByPair(fresh.links),
      });
      const incompleteImpact = impacts.find((impact) => impact.incomplete);
      if (incompleteImpact) {
        if (preOverrideSnapshot) {
          draftRef.current = preOverrideSnapshot.draft;
          setDraft(preOverrideSnapshot.draft);
          conflictsRef.current = preOverrideSnapshot.conflicts;
          setConflicts(preOverrideSnapshot.conflicts);
        }
        pendingAfterSaveRef.current = null;
        setSaveError(
          translateRef.current(
            incompleteImpact.incompleteReason === 'queue_evidence_unavailable'
              ? 'orca.peerLink.errors.queueEvidenceUnavailable'
              : 'orca.peerLink.errors.preconditionUnsupported',
          ),
        );
        return;
      }

      const overrideKeySet = new Set(overrideUpgradeChanges.map((item) => item.pairKey));
      saveConfirmPreOverrideRef.current = preOverrideSnapshot;
      confirmedSaveChangesRef.current = remainingDelta;
      setConfirmedSaveChanges(remainingDelta);
      confirmedOverrideUpgradeKeysRef.current = overrideKeySet;
      setConfirmedOverrideUpgradeKeys(overrideKeySet);
      setConfirmedDisconnectImpacts(impacts);
      saveConfirmDeltaSigRef.current = buildDeltaChangeSignature(remainingDelta);
      saveConfirmImpactSigRef.current = buildDisconnectImpactSignature(impacts);
      saveConfirmScopeRef.current = snapshotScopeRef.current;
      saveConfirmBaselineRef.current = preparedDraft.baselineByPair;
      saveConfirmPreviewRef.current = fresh.disconnectPreviewByPair;
      saveConfirmOpenRef.current = true;
      setSaveConfirmOpen(true);
    } catch {
      if (
        !mountedRef.current
        || !isDataOwnerGenerationCurrent(owner)
        || seq !== snapshotSeqRef.current
        || disabledExternallyRef.current
      ) {
        return;
      }
      pendingAfterSaveRef.current = null;
      setSaveError(translateRef.current('orca.peerLink.errors.saveFailed'));
    } finally {
      if (seq === snapshotSeqRef.current) {
        savingRef.current = false;
        if (mountedRef.current && isDataOwnerGenerationCurrent(owner)) {
          setSaving(false);
          if (!leftView && trailingRefreshNeededRef.current && !disabledExternallyRef.current) {
            trailingRefreshNeededRef.current = false;
            void runBackgroundSnapshotRefresh(owner);
          }
        }
      }
    }
  }, [
    applyDisabledExternally,
    applySnapshotData,
    armedSessionId,
    cancelWire,
    fetchSnapshot,
    mapBackendError,
    members,
    resetDraftForDurableScopeBoundary,
    runBackgroundSnapshotRefresh,
    teamId,
  ]);

  const executeSave = useCallback(async () => {
    if (savingRef.current || disabledExternallyRef.current) return;
    const api = window.electronAPI?.orcaPeerCollab;
    const changes =
      confirmedSaveChangesRef.current.length > 0
        ? confirmedSaveChangesRef.current
        : computePeerLinkDeltaChanges(draftRef.current);
    if (!api?.setTeamLinks || changes.length === 0) {
      clearSaveConfirmState();
      pendingAfterSaveRef.current = null;
      return;
    }
    if (!serverPreconditionSupportedRef.current || !saveConfirmPreviewRef.current || !saveConfirmBaselineRef.current) {
      clearSaveConfirmState();
      pendingAfterSaveRef.current = null;
      setSaveError(
        translateRef.current(
          writePreconditionRejectedRef.current
            ? 'orca.peerLink.errors.preconditionWriteUnverified'
            : 'orca.peerLink.errors.preconditionUnsupported',
        ),
      );
      return;
    }

    const owner = getDataOwnerGeneration();
    const preCheckSeq = ++snapshotSeqRef.current;
    savingRef.current = true;
    trailingRefreshNeededRef.current = false;
    setSaving(true);
    setSaveError(null);
    setRefreshWarning(null);

    let preDelta = changes;
    let preBaseline = draftRef.current.baselineByPair;
    let prePreview: Record<string, OrcaBoardPairDisconnectPreview> | null = null;

    try {
      const preCheckDisconnectPairs = toActiveDisconnectPreviewPairs(
        changes,
        saveConfirmBaselineRef.current,
      );
      const preCheck = await fetchSnapshot({
        includeDisconnectPreview: true,
        disconnectPreviewPairs: preCheckDisconnectPairs,
      });
      if (
        !mountedRef.current
        || !isDataOwnerGenerationCurrent(owner)
        || preCheckSeq !== snapshotSeqRef.current
        || disabledExternallyRef.current
      ) {
        if (preCheckSeq === snapshotSeqRef.current) {
          savingRef.current = false;
          pendingAfterSaveRef.current = null;
          if (mountedRef.current && isDataOwnerGenerationCurrent(owner)) setSaving(false);
        }
        return;
      }
      if (!preCheck.ok) {
        savingRef.current = false;
        setSaving(false);
        clearSaveConfirmState({ restorePreOverride: true });
        pendingAfterSaveRef.current = null;
        if (isFeatureDisabledCode(preCheck.errorCode)) {
          applyDisabledExternally();
        } else {
          setSaveError(mapBackendError(preCheck.errorCode, preCheck.message));
        }
        return;
      }

      const previousPreCheckScope = snapshotScopeRef.current;
      const supported = applySnapshotData(preCheck, true);
      if (previousPreCheckScope !== null && !sameDurableTeamScope(previousPreCheckScope, snapshotScopeRef.current)) {
        savingRef.current = false;
        setSaving(false);
        resetDraftForDurableScopeBoundary(preCheck.links);
        setSaveError(translateRef.current('orca.peerLink.errors.confirmLinksChanged'));
        return;
      }
      if (!supported || !preCheck.disconnectPreviewByPair) {
        savingRef.current = false;
        setSaving(false);
        clearSaveConfirmState({ restorePreOverride: true });
        pendingAfterSaveRef.current = null;
        setSaveError(
          translateRef.current(
            writePreconditionRejectedRef.current
              ? 'orca.peerLink.errors.preconditionWriteUnverified'
              : 'orca.peerLink.errors.preconditionUnsupported',
          ),
        );
        return;
      }

      if (!sameSnapshotScopeIdentity(saveConfirmScopeRef.current, snapshotScopeRef.current)) {
        savingRef.current = false;
        setSaving(false);
        clearSaveConfirmState({ restorePreOverride: true });
        pendingAfterSaveRef.current = null;
        setSaveError(translateRef.current('orca.peerLink.errors.confirmLinksChanged'));
        return;
      }

      const { conflicts: preDetected, nonConflictingRebasedDraft } = detectPeerLinkConflicts({
        draft: draftRef.current,
        latestServerLinks: preCheck.links,
      });
      const preCheckLinksByPair = indexLinksByPair(preCheck.links);
      const stillMatchingUpgrades = computeConfirmedOverrideUpgradesIfStillMatching(preCheckLinksByPair);
      preDelta = mergePeerLinkChanges(
        computePeerLinkDeltaChanges(nonConflictingRebasedDraft),
        stillMatchingUpgrades,
      );
      preBaseline = nonConflictingRebasedDraft.baselineByPair;
      prePreview = preCheck.disconnectPreviewByPair;
      const preImpacts = buildDisconnectImpactsFromPreview({
        changes: preDelta,
        disconnectPreviewByPair: preCheck.disconnectPreviewByPair,
        latestLinksByPair: preCheckLinksByPair,
      });

      const preDeltaSig = buildDeltaChangeSignature(preDelta);
      const preImpactSig = buildDisconnectImpactSignature(preImpacts);
      const preDeltaChanged = preDeltaSig !== saveConfirmDeltaSigRef.current;
      const preImpactChanged = preImpactSig !== saveConfirmImpactSigRef.current;
      const preIncompleteImpact = preImpacts.find((impact) => impact.incomplete);
      if (
        preDetected.length > 0
        || preDeltaChanged
        || preImpactChanged
        || Boolean(preIncompleteImpact)
      ) {
        const preOverride = saveConfirmPreOverrideRef.current;
        clearSaveConfirmState();
        pendingAfterSaveRef.current = null;
        savingRef.current = false;
        setSaving(false);
        const finalConflictEval = preOverride
          ? detectPeerLinkConflicts({
              draft: preOverride.draft,
              latestServerLinks: preCheck.links,
            })
          : { conflicts: preDetected, nonConflictingRebasedDraft };
        draftRef.current = finalConflictEval.nonConflictingRebasedDraft;
        setDraft(finalConflictEval.nonConflictingRebasedDraft);
        conflictsRef.current = finalConflictEval.conflicts;
        setConflicts(finalConflictEval.conflicts);
        if (finalConflictEval.conflicts.length > 0) {
          setConflictReverifyNotice(translateRef.current('orca.peerLink.conflictUpdatedReverify'));
          setConflictReverifyCount((count) => count + 1);
        } else {
          setSaveError(
            translateRef.current(
              preIncompleteImpact?.incompleteReason === 'queue_evidence_unavailable'
                ? 'orca.peerLink.errors.queueEvidenceUnavailable'
                : preDeltaChanged
                  ? 'orca.peerLink.errors.confirmLinksChanged'
                  : 'orca.peerLink.errors.confirmImpactChanged',
            ),
          );
        }
        return;
      }

      draftRef.current = nonConflictingRebasedDraft;
      setDraft(nonConflictingRebasedDraft);
    } catch {
      if (
        !mountedRef.current
        || !isDataOwnerGenerationCurrent(owner)
        || preCheckSeq !== snapshotSeqRef.current
        || disabledExternallyRef.current
      ) {
        if (preCheckSeq === snapshotSeqRef.current) {
          savingRef.current = false;
          pendingAfterSaveRef.current = null;
          if (mountedRef.current && isDataOwnerGenerationCurrent(owner)) setSaving(false);
        }
        return;
      }
      savingRef.current = false;
      setSaving(false);
      clearSaveConfirmState({ restorePreOverride: true });
      pendingAfterSaveRef.current = null;
      setSaveError(translateRef.current('orca.peerLink.errors.saveFailed'));
      return;
    }

    let preconditionedChanges: ReturnType<typeof buildPreconditionedLinkChanges>;
    try {
      preconditionedChanges = buildPreconditionedLinkChanges({
        changes: preDelta,
        baselineByPair: preBaseline,
        disconnectPreviewByPair: prePreview,
      });
    } catch {
      savingRef.current = false;
      setSaving(false);
      clearSaveConfirmState({ restorePreOverride: true });
      pendingAfterSaveRef.current = null;
      setSaveError(translateRef.current('orca.peerLink.errors.queueEvidenceUnavailable'));
      return;
    }

    const commitSeq = ++snapshotSeqRef.current;
    commitInFlightRef.current = true;
    suppressBoardEchoRef.current = true;
    trailingRefreshNeededRef.current = false;

    let saveResponse: Awaited<ReturnType<typeof api.setTeamLinks>>;
    try {
      saveResponse = await api.setTeamLinks({
        teamId,
        actor: 'user',
        changes: preconditionedChanges,
      });
    } catch {
      const isCurrentCommit = commitSeq === snapshotSeqRef.current;
      if (isCurrentCommit) {
        commitInFlightRef.current = false;
        suppressBoardEchoRef.current = false;
        savingRef.current = false;
        pendingAfterSaveRef.current = null;
      }
      if (
        !mountedRef.current
        || !isDataOwnerGenerationCurrent(owner)
        || !isCurrentCommit
        || disabledExternallyRef.current
      ) {
        if (isCurrentCommit && mountedRef.current && isDataOwnerGenerationCurrent(owner)) {
          setSaving(false);
        }
        return;
      }
      setSaving(false);
      clearSaveConfirmState({ restorePreOverride: true });
      setSaveError(translateRef.current('orca.peerLink.errors.saveOutcomeUncertain'));
      if (trailingRefreshNeededRef.current && !disabledExternallyRef.current) {
        trailingRefreshNeededRef.current = false;
        void runBackgroundSnapshotRefresh(owner);
      }
      return;
    }

    const isCurrentCommitResponse = commitSeq === snapshotSeqRef.current;
    if (isCurrentCommitResponse) {
      commitInFlightRef.current = false;
    }
    if (
      !mountedRef.current
      || !isDataOwnerGenerationCurrent(owner)
      || !isCurrentCommitResponse
      || disabledExternallyRef.current
    ) {
      if (isCurrentCommitResponse) {
        suppressBoardEchoRef.current = false;
        savingRef.current = false;
        pendingAfterSaveRef.current = null;
        if (mountedRef.current && isDataOwnerGenerationCurrent(owner)) setSaving(false);
      }
      return;
    }

    if (!saveResponse.ok) {
      const preOverride = saveConfirmPreOverrideRef.current;
      clearSaveConfirmState();
      pendingAfterSaveRef.current = null;
      if (isFeatureDisabledCode(saveResponse.errorCode)) {
        suppressBoardEchoRef.current = false;
        savingRef.current = false;
        setSaving(false);
        applyDisabledExternally();
        return;
      }

      if (saveResponse.errorCode === 'PRECONDITION_CONFLICT') {
        const hasImpactConflict = Boolean(
          saveResponse.conflicts?.some((item) => item.reason === 'disconnect_impact_changed'),
        );
        try {
          const refreshedConflict = await fetchSnapshot({
            includeDisconnectPreview: true,
            disconnectPreviewPairs: [],
          });
          if (
            !mountedRef.current
            || !isDataOwnerGenerationCurrent(owner)
            || commitSeq !== snapshotSeqRef.current
          ) {
            return;
          }
          if (!refreshedConflict.ok) {
            if (isFeatureDisabledCode(refreshedConflict.errorCode)) {
              applyDisabledExternally();
              return;
            }
            if (preOverride) {
              restorePreOverrideAgainstLatest(preOverride);
            }
            setSaveError(
              translateRef.current(
                hasImpactConflict
                  ? 'orca.peerLink.errors.preconditionConflictImpact'
                  : 'orca.peerLink.errors.preconditionConflictLink',
              ),
            );
          } else {
            const previousConflictScope = snapshotScopeRef.current;
            const supported = applySnapshotData(refreshedConflict, true);
            if (
              previousConflictScope !== null
              && !sameDurableTeamScope(previousConflictScope, snapshotScopeRef.current)
            ) {
              resetDraftForDurableScopeBoundary(refreshedConflict.links);
              setSaveError(translateRef.current('orca.peerLink.errors.confirmLinksChanged'));
            } else {
              const canRestorePreOverride = Boolean(
                preOverride
                && preOverride.teamId === teamId
                && sameDurableTeamScope(preOverride.scope, snapshotScopeRef.current),
              );
              const { conflicts: latestDetected, nonConflictingRebasedDraft } = detectPeerLinkConflicts({
                draft: canRestorePreOverride && preOverride ? preOverride.draft : draftRef.current,
                latestServerLinks: refreshedConflict.links,
              });
              draftRef.current = nonConflictingRebasedDraft;
              setDraft(nonConflictingRebasedDraft);
              conflictsRef.current = latestDetected;
              setConflicts(latestDetected);
              if (latestDetected.length > 0) {
                setConflictReverifyNotice(translateRef.current('orca.peerLink.conflictUpdatedReverify'));
                setConflictReverifyCount((count) => count + 1);
              } else {
                setConflictReverifyNotice(null);
              }
              if (!supported) {
                setSaveError(
                  translateRef.current(
                    writePreconditionRejectedRef.current
                      ? 'orca.peerLink.errors.preconditionWriteUnverified'
                      : 'orca.peerLink.errors.preconditionUnsupported',
                  ),
                );
              } else if (latestDetected.length > 0) {
                setSaveError(translateRef.current('orca.peerLink.errors.preconditionConflictLink'));
              } else {
                setSaveError(
                  translateRef.current(
                    hasImpactConflict
                      ? 'orca.peerLink.errors.preconditionConflictImpact'
                      : 'orca.peerLink.errors.preconditionConflictLink',
                  ),
                );
              }
            }
          }
        } catch {
          if (
            mountedRef.current
            && isDataOwnerGenerationCurrent(owner)
            && commitSeq === snapshotSeqRef.current
            && !disabledExternallyRef.current
          ) {
            if (preOverride) {
              restorePreOverrideAgainstLatest(preOverride);
            }
            setSaveError(
              translateRef.current(
                hasImpactConflict
                  ? 'orca.peerLink.errors.preconditionConflictImpact'
                  : 'orca.peerLink.errors.preconditionConflictLink',
              ),
            );
          }
        } finally {
          if (commitSeq === snapshotSeqRef.current) {
            suppressBoardEchoRef.current = false;
            savingRef.current = false;
            if (mountedRef.current && isDataOwnerGenerationCurrent(owner)) {
              setSaving(false);
              if (trailingRefreshNeededRef.current && !disabledExternallyRef.current) {
                trailingRefreshNeededRef.current = false;
                void runBackgroundSnapshotRefresh(owner);
              }
            }
          }
        }
        return;
      }

      if (preOverride) {
        restorePreOverrideAgainstLatest(preOverride);
      }

      if (saveResponse.errorCode === 'UNSUPPORTED_CAPABILITY') {
        writePreconditionRejectedRef.current = true;
        serverPreconditionSupportedRef.current = false;
        setServerPreconditionSupported(false);
        suppressBoardEchoRef.current = false;
        savingRef.current = false;
        setSaving(false);
        setSaveError(translateRef.current('orca.peerLink.errors.preconditionUnsupported'));
        return;
      }

      suppressBoardEchoRef.current = false;
      savingRef.current = false;
      setSaving(false);
      setSaveError(mapBackendError(saveResponse.errorCode, saveResponse.message));
      if (trailingRefreshNeededRef.current && !disabledExternallyRef.current) {
        trailingRefreshNeededRef.current = false;
        void runBackgroundSnapshotRefresh(owner);
      }
      return;
    }

    if (saveResponse.preconditionsEnforced !== true) {
      writePreconditionRejectedRef.current = true;
      serverPreconditionSupportedRef.current = false;
      setServerPreconditionSupported(false);
      clearSaveConfirmState();
      pendingAfterSaveRef.current = null;
      suppressBoardEchoRef.current = false;
      savingRef.current = false;
      setSaving(false);
      setSaveError(translateRef.current('orca.peerLink.errors.preconditionWriteUnverified'));
      void runBackgroundSnapshotRefresh(owner);
      return;
    }

    const mergedLinks = mergeSavedServerLinks(latestServerLinksRef.current, saveResponse.links);
    const prunedLocal = pruneLocalStateAfterSave({
      liveQueue: liveQueueRef.current,
      messages: peerMessagesRef.current,
      voidedMessageIds: saveResponse.voidedMessageIds,
    });
    const cleanDraft = createPeerLinkDraft(mergedLinks);
    draftRef.current = cleanDraft;
    setDraft(cleanDraft);
    latestServerLinksRef.current = mergedLinks;
    setLatestServerLinks(mergedLinks);
    liveQueueRef.current = prunedLocal.liveQueue;
    setLiveQueue(prunedLocal.liveQueue);
    peerMessagesRef.current = prunedLocal.messages;
    setPeerMessages(prunedLocal.messages);
    conflictsRef.current = [];
    setConflicts([]);
    setConflictReverifyNotice(null);
    clearSaveConfirmState();

    toast.success(translateRef.current('orca.peerLink.savedToast', { count: preDelta.length }));
    const afterSave = pendingAfterSaveRef.current;
    pendingAfterSaveRef.current = null;
    if (afterSave) {
      suppressBoardEchoRef.current = false;
      savingRef.current = false;
      setSaving(false);
      afterSave();
      return;
    }

    const postSaveSeq = ++snapshotSeqRef.current;
    trailingRefreshNeededRef.current = false;
    try {
      const refreshed = await fetchSnapshot({
        includeDisconnectPreview: true,
        disconnectPreviewPairs: [],
      });
      if (
        !mountedRef.current
        || !isDataOwnerGenerationCurrent(owner)
        || postSaveSeq !== snapshotSeqRef.current
        || disabledExternallyRef.current
      ) {
        return;
      }
      if (refreshed.ok) {
        const refreshedDraft = createPeerLinkDraft(refreshed.links);
        draftRef.current = refreshedDraft;
        setDraft(refreshedDraft);
        const supported = applySnapshotData(refreshed, false);
        if (!supported) {
          setSaveError(translateRef.current('orca.peerLink.errors.preconditionUnsupported'));
        }
      } else if (isFeatureDisabledCode(refreshed.errorCode)) {
        applyDisabledExternally();
      } else {
        setRefreshWarning(translateRef.current('orca.peerLink.errors.savedButRefreshFailed'));
      }
    } catch {
      if (
        mountedRef.current
        && isDataOwnerGenerationCurrent(owner)
        && postSaveSeq === snapshotSeqRef.current
        && !disabledExternallyRef.current
      ) {
        setRefreshWarning(translateRef.current('orca.peerLink.errors.savedButRefreshFailed'));
      }
    } finally {
      if (postSaveSeq === snapshotSeqRef.current) {
        suppressBoardEchoRef.current = false;
        savingRef.current = false;
        if (mountedRef.current && isDataOwnerGenerationCurrent(owner)) {
          setSaving(false);
          if (trailingRefreshNeededRef.current && !disabledExternallyRef.current) {
            trailingRefreshNeededRef.current = false;
            void runBackgroundSnapshotRefresh(owner);
          }
        }
      }
    }
  }, [
    applyDisabledExternally,
    applySnapshotData,
    clearSaveConfirmState,
    computeConfirmedOverrideUpgradesIfStillMatching,
    fetchSnapshot,
    mapBackendError,
    resetDraftForDurableScopeBoundary,
    restorePreOverrideAgainstLatest,
    runBackgroundSnapshotRefresh,
    teamId,
  ]);

  const handleFitZoom = () => {
    const viewport = viewportRef.current;
    const stage = stageRef.current;
    if (!viewport || !stage) {
      setZoom(1);
      return;
    }
    const availableW = Math.max(320, viewport.clientWidth - 40);
    const availableH = Math.max(240, viewport.clientHeight - 40);
    const naturalW = stage.offsetWidth || stageNaturalSize?.w || availableW;
    const naturalH = stage.offsetHeight || stageNaturalSize?.h || availableH;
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
    if (hoverTargetKind === 'pending_add') {
      return t('orca.peerLink.wireHintAlreadyPendingAdd');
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

  const handleWireAction = (peerSessionId: string) => {
    if (!activeSessionId || armedSessionId || disabledExternally || saving) return;
    const state = getPairVisualState(draftRef.current, activeSessionId, peerSessionId);
    if (state === 'saved') {
      handleAskDisconnect(peerSessionId);
    } else if (state === 'pending_add') {
      handleCancelPendingAdd(peerSessionId);
    } else if (state === 'pending_remove') {
      handleRestorePendingRemove(peerSessionId);
    }
  };

  const connectCount = deltaChanges.filter((item) => item.action === 'connect').length;
  const disconnectCount = deltaChanges.filter((item) => item.action === 'disconnect').length;
  const hasOtherMemberChanges =
    connectCount > activeMemberRelations.pendingAddPeers.length
    || disconnectCount > activeMemberRelations.pendingRemovePeers.length;

  const draftSummaryText = useMemo(() => {
    if (connectCount === 0 && disconnectCount === 0) return '';
    const addedLabel = connectCount > 0 ? t('orca.peerLink.pendingAddCount', { count: connectCount }) : '';
    const removedLabel = disconnectCount > 0 ? t('orca.peerLink.pendingDisconnectCount', { count: disconnectCount }) : '';
    const core = addedLabel && removedLabel
      ? t('orca.peerLink.pendingChangesJoin', { added: addedLabel, removed: removedLabel })
      : addedLabel || removedLabel;
    return hasOtherMemberChanges
      ? t('orca.peerLink.pendingChangesTeamScope', { summary: core })
      : core;
  }, [connectCount, disconnectCount, hasOtherMemberChanges, t]);

  const stageSizerStyle = useMemo<CSSProperties>(() => {
    if (zoom === 1 || !stageNaturalSize) {
      return { width: '100%', maxWidth: isCompactSmallTeam ? '780px' : '1080px' };
    }
    return {
      width: `${Math.ceil(stageNaturalSize.w * zoom)}px`,
      height: `${Math.ceil(stageNaturalSize.h * zoom)}px`,
    };
  }, [isCompactSmallTeam, stageNaturalSize, zoom]);

  const stageTransformStyle = useMemo<CSSProperties>(() => {
    if (zoom === 1 || !stageNaturalSize) {
      return {};
    }
    return {
      width: `${stageNaturalSize.w}px`,
      maxWidth: 'none',
      transform: `scale(${zoom})`,
    };
  }, [stageNaturalSize, zoom]);

  const disconnectDialogDescription = useMemo(() => {
    if (!pendingDisconnect) return '';
    const parts: string[] = [
      t('orca.peerLink.disconnectDialogBody', {
        memberA: memberDisplay(pendingDisconnect.memberASessionId),
        memberB: memberDisplay(pendingDisconnect.memberBSessionId),
      }),
    ];
    const impact = pendingDisconnect.impact;
    if (pendingDisconnect.loadingImpact) {
      parts.push(t('orca.peerLink.disconnectImpactLoading'));
    } else if (impact) {
      if (impact.pendingCount > 0) {
        parts.push(t('orca.peerLink.disconnectPendingImpact', { count: impact.pendingCount }));
      }
      if ((impact.uncertainCount ?? 0) > 0) {
        parts.push(t('orca.peerLink.disconnectUncertainInfo', { count: impact.uncertainCount }));
      }
      if (impact.consumingCount > 0) {
        parts.push(t('orca.peerLink.disconnectConsumingInfo', { count: impact.consumingCount }));
      }
      if (impact.incomplete) {
        parts.push(t('orca.peerLink.disconnectImpactIncomplete'));
      }
      if (impact.pendingCount === 0 && !impact.incomplete) {
        parts.push(t('orca.peerLink.disconnectNoImpactAssurance'));
      }
    } else {
      parts.push(t('orca.peerLink.disconnectNoImpactAssurance'));
    }
    return parts.join(' ');
  }, [memberDisplay, pendingDisconnect, t]);

  const restoreDisconnectFocusTarget = useCallback((): HTMLElement | null => {
    const opener = disconnectOpenerRef.current;
    if (opener?.element?.isConnected && !opener.element.hasAttribute('disabled')) {
      return opener.element;
    }
    if (opener?.peerSessionId) {
      const samePeerChip = disconnectChipRefs.current.get(opener.peerSessionId);
      if (samePeerChip?.isConnected && !samePeerChip.disabled) {
        return samePeerChip;
      }
    }
    const disconnectChips = activeMemberRelations.savedPeers
      .map((peerId) => disconnectChipRefs.current.get(peerId))
      .filter((chip): chip is HTMLButtonElement => Boolean(chip?.isConnected && !chip.disabled));
    if (disconnectChips.length > 0) {
      const idx = opener ? Math.min(opener.chipIndex, disconnectChips.length - 1) : 0;
      return disconnectChips[Math.max(0, idx)] ?? null;
    }
    if (opener?.peerSessionId) {
      const restoreChip = restoreChipRefs.current.get(opener.peerSessionId);
      if (restoreChip?.isConnected && !restoreChip.disabled) {
        return restoreChip;
      }
    }
    const anyFooterChip = getOrderedEnabledFooterChips()[0];
    if (anyFooterChip) {
      return anyFooterChip;
    }
    if (activeSessionId) {
      const activeCard = cardRefs.current.get(activeSessionId);
      if (activeCard?.isConnected && !activeCard.disabled) return activeCard;
    }
    if (saveButtonRef.current?.isConnected && !saveButtonRef.current.disabled) {
      return saveButtonRef.current;
    }
    if (cancelButtonRef.current?.isConnected && !cancelButtonRef.current.disabled) {
      return cancelButtonRef.current;
    }
    return backButtonRef.current?.isConnected && !backButtonRef.current.disabled
      ? backButtonRef.current
      : null;
  }, [activeMemberRelations.savedPeers, activeSessionId, getOrderedEnabledFooterChips]);

  const restoreSaveConfirmFocusTarget = useCallback((): HTMLElement | null => {
    const opener = saveConfirmOpenerRef.current;
    if (opener?.element?.isConnected && !opener.element.hasAttribute('disabled')) {
      return opener.element;
    }
    const keyedTarget =
      opener?.key === 'conflict_override'
        ? conflictOverrideButtonRef.current
        : opener?.key === 'save'
          ? saveButtonRef.current
          : opener?.key === 'cancel'
            ? cancelButtonRef.current
            : opener?.key === 'back'
              ? backButtonRef.current
              : null;
    if (keyedTarget?.isConnected && !keyedTarget.disabled) {
      return keyedTarget;
    }
    if (saveButtonRef.current?.isConnected && !saveButtonRef.current.disabled) {
      return saveButtonRef.current;
    }
    if (backButtonRef.current?.isConnected && !backButtonRef.current.disabled) {
      return backButtonRef.current;
    }
    const activeCard = activeSessionId ? cardRefs.current.get(activeSessionId) : null;
    return activeCard?.isConnected && !activeCard.disabled ? activeCard : null;
  }, [activeSessionId]);

  const restoreLeaveGuardFocusTarget = useCallback((): HTMLElement | null => {
    const opener = leaveGuardOpenerRef.current;
    if (opener?.isConnected && !opener.hasAttribute('disabled')) {
      return opener;
    }
    return backButtonRef.current?.isConnected && !backButtonRef.current.disabled
      ? backButtonRef.current
      : null;
  }, []);

  const restoreReloadConfirmFocusTarget = useCallback((): HTMLElement | null => {
    const opener = reloadConfirmOpenerRef.current;
    if (opener?.isConnected && !opener.hasAttribute('disabled')) {
      return opener;
    }
    return backButtonRef.current?.isConnected && !backButtonRef.current.disabled
      ? backButtonRef.current
      : null;
  }, []);

  const displayedSaveChanges = saveConfirmOpen && confirmedSaveChanges.length > 0
    ? confirmedSaveChanges
    : deltaChanges;
  const saveDialogBaseline = saveConfirmOpen && saveConfirmBaselineRef.current
    ? saveConfirmBaselineRef.current
    : draft.baselineByPair;
  const hasOwnershipOverrideInSave = useMemo(
    () => displayedSaveChanges.some((change) => {
      const kind = classifyPeerLinkSaveChangeKind({
        change,
        baselineByPair: saveDialogBaseline,
        overrideUpgradeKeys: confirmedOverrideUpgradeKeys,
      });
      return kind === 'keep_connected_user_override' || kind === 'keep_disconnected_user_override';
    }),
    [confirmedOverrideUpgradeKeys, displayedSaveChanges, saveDialogBaseline],
  );

  return (
    <div
      ref={shellRef}
      className="peer-link-shell flex min-h-0 flex-1 flex-col overflow-hidden"
      data-testid="orca-peer-link-orchestrator"
      data-wiring={armedSessionId ? 'true' : undefined}
      onClick={handleBlankSurfaceClick}
    >
      <header className="flex h-[68px] shrink-0 min-w-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3">
        <div className="flex min-w-0 flex-1 items-center gap-3">
          <Button
            ref={backButtonRef}
            type="button"
            size="sm"
            variant="secondary"
            tone="quiet"
            className="shrink-0 gap-1.5"
            data-testid="peer-link-back-button"
            disabled={saving}
            onClick={(event) => {
              event.stopPropagation();
              requestLeave(onReturnToTeam, event.currentTarget);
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
              {' · '}
              {t('orca.peerLink.semanticNote')}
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
            onClick={(event) => requestLeave(onCloseDialog, event.currentTarget)}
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
            <AlertTriangle size={15} className="mt-0.5 shrink-0 text-[var(--peer-pending-remove)]" aria-hidden />
            <div className="min-w-0 space-y-1">
              <p className="font-medium text-[var(--text-primary)]">
                {t('orca.peerLink.conflictTitle', { count: conflicts.length })}
              </p>
              {conflictReverifyNotice && (
                <p
                  role="status"
                  data-testid="peer-link-conflict-reverify-notice"
                  data-reverify-count={conflictReverifyCount}
                  className="font-medium text-[var(--peer-pending-remove)]"
                >
                  {conflictReverifyNotice}
                </p>
              )}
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
              ref={conflictOverrideButtonRef}
              type="button"
              size="sm"
              variant="cta"
              palette="confirmation"
              data-testid="peer-link-conflict-override"
              disabled={saving || disabledExternally}
              onPointerDown={(event) => {
                if (event.pointerType === 'mouse' && event.button !== 0) return;
                captureOverridePressGesture(event.currentTarget);
              }}
              onPointerCancel={() => {
                clearOverridePressGesture();
              }}
              onBlur={() => {
                if (overridePressCleanupRef.current === null) {
                  clearOverridePressGesture();
                }
              }}
              onKeyDown={(event) => {
                if (!event.repeat && (event.key === ' ' || event.key === 'Enter')) {
                  if (overridePressCleanupRef.current === null && overridePressGestureRef.current === null) {
                    captureOverridePressGesture();
                  }
                }
              }}
              onClick={(event) => {
                const captured = overridePressGestureRef.current;
                clearOverridePressGesture();
                pendingAfterSaveRef.current = null;
                void beginSaveFlow(true, captured, event.currentTarget);
              }}
            >
              {t('orca.peerLink.overrideWithUserDecision')}
            </Button>
          </div>
        </div>
      )}

      {refreshWarning && !loadError && !saveError && (
        <div
          role="status"
          data-testid="peer-link-refresh-warning-banner"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-2.5 text-12 text-[var(--text-primary)]"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle size={14} className="shrink-0 text-[var(--peer-pending-remove)]" aria-hidden />
            <span className="min-w-0">{refreshWarning}</span>
          </div>
          {!disabledExternally && (
            <Button
              type="button"
              size="sm"
              variant="secondary"
              data-testid="peer-link-refresh-retry"
              onClick={() => void loadInitialLinks()}
            >
              <RefreshCw size={13} aria-hidden />
              {t('orca.peerLink.reloadLatest')}
            </Button>
          )}
        </div>
      )}

      {(loadError || saveError || (!disabledExternally && invalidDraftChanges.length > 0)) && (
        <div
          role="alert"
          data-testid="peer-link-error-banner"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border-default)] bg-[var(--surface-elevated)] px-5 py-2.5 text-12 text-[var(--error-fg)]"
          onClick={(event) => event.stopPropagation()}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <AlertTriangle size={14} className="shrink-0" aria-hidden />
            <span className="min-w-0">
              {saveError ?? loadError ?? t('orca.peerLink.errors.invalidDraftHint', { count: invalidDraftChanges.length })}
            </span>
          </div>
          {!disabledExternally && (
            <div className="flex shrink-0 items-center gap-2">
              {invalidDraftChanges.length > 0 && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="peer-link-prune-invalid"
                  onClick={handlePruneInvalidDraft}
                >
                  {t('orca.peerLink.pruneInvalidDraft')}
                </Button>
              )}
              {saveError && isDirty && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  data-testid="peer-link-dismiss-error"
                  onClick={() => setSaveError(null)}
                >
                  {t('orca.peerLink.continueEditing')}
                </Button>
              )}
              <Button
                type="button"
                size="sm"
                variant="secondary"
                data-testid="peer-link-retry-load"
                onClick={(event) => handleRequestReloadLatest(event.currentTarget)}
              >
                <RefreshCw size={13} aria-hidden />
                {t('orca.peerLink.reloadLatest')}
              </Button>
            </div>
          )}
        </div>
      )}

      <div
        ref={viewportRef}
        data-testid="peer-link-viewport"
        className="peer-link-viewport min-h-0 flex-1 overflow-auto overscroll-contain px-5 py-4"
        onMouseMove={(event) => {
          lastWirePointerRef.current = { x: event.clientX, y: event.clientY };
        }}
        onMouseLeave={() => {
          lastWirePointerRef.current = null;
          setHoveredWirePairKey(null);
          setAmbiguousWireHovered(false);
        }}
      >
        {loading ? (
          <div className="flex h-full min-h-[260px] flex-col items-center justify-center gap-2 text-13 text-[var(--text-secondary)]">
            <Spinner size={18} />
            <span>{t('orca.peerLink.loading')}</span>
          </div>
        ) : (
          <div className="peer-link-stage-sizer" style={stageSizerStyle}>
            <div
              ref={stageRef}
              className="peer-link-stage flex flex-col items-center"
              data-compact={isCompactSmallTeam ? 'true' : undefined}
              style={stageTransformStyle}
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
                className="flex max-w-[460px] items-center gap-2.5 px-2 py-1"
              >
                <span className="grid size-8 shrink-0 place-items-center rounded-full bg-[var(--surface-chip)] text-[var(--text-primary)]">
                  <Network size={16} aria-hidden />
                </span>
                <div className="min-w-0">
                  <p
                    className="truncate text-13 font-semibold text-[var(--text-primary)]"
                    title={t('orca.peerLink.leadCardTitle', { name: leadName })}
                  >
                    {t('orca.peerLink.leadCardTitle', { name: leadName })}
                  </p>
                  <p className="truncate text-12 text-[var(--text-secondary)]">
                    {leadDeviceName && leadDeviceName !== localDeviceName
                      ? `${t('orca.peerLink.leadAlwaysConnected')} · ${leadDeviceName}`
                      : t('orca.peerLink.leadAlwaysConnected')}
                  </p>
                </div>
              </div>

              <div className="h-4 w-px bg-[var(--border-default)]" aria-hidden />

              <div className="flex w-full flex-col gap-4">
                {deviceGroups.map((group) => {
                  const columns = gridColumnCount(group.members.length);
                  return (
                    <section
                      key={group.deviceId ?? 'local'}
                      ref={!group.isRemote ? localBoardRef : undefined}
                      data-testid={group.isRemote ? `peer-link-remote-device-${group.deviceId}` : 'peer-link-local-device'}
                      className={cn(
                        'relative rounded-xl border py-5 pl-5 pr-8',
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
                            const pairVisualState: PeerLinkVisualState = !isOrigin
                              && activeSessionId !== null
                              && member.connectable
                              ? getPairVisualState(draft, activeSessionId, member.sessionId)
                              : 'none';
                            const cardDataState = isOrigin
                              ? 'origin'
                              : pairVisualState === 'saved'
                                ? 'linked'
                                : pairVisualState === 'pending_add'
                                  ? 'pending-add'
                                  : pairVisualState === 'pending_remove'
                                    ? 'pending-remove'
                                    : 'idle';
                            const cardLinkState = pairVisualState === 'saved'
                              ? 'saved'
                              : pairVisualState === 'pending_add'
                                ? 'pending-add'
                                : pairVisualState === 'pending_remove'
                                  ? 'pending-remove'
                                  : undefined;
                            const isHoveredTarget = hoverTargetSessionId === member.sessionId;
                            const wireTargetState = !armedSessionId || !isHoveredTarget
                              ? undefined
                              : hoverTargetKind === 'connectable'
                                ? 'connectable'
                                : hoverTargetKind === 'remote' || hoverTargetKind === 'linked' || hoverTargetKind === 'pending_add'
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
                                  data-state={cardDataState}
                                  data-link-state={cardLinkState}
                                  data-wire-target={wireTargetState}
                                  data-unconnectable={!member.connectable ? 'true' : undefined}
                                  aria-pressed={isOrigin}
                                  title={formatMemberWithDisambiguator(member)}
                                  onFocus={() => {
                                    if (!armedSessionId) return;
                                    const nextKind = classifyWireTarget(armedSessionId, member.sessionId);
                                    hoverTargetSessionIdRef.current = member.sessionId;
                                    hoverTargetKindRef.current = nextKind;
                                    setHoverTargetSessionId(member.sessionId);
                                    setHoverTargetKind(nextKind);
                                  }}
                                  onBlur={(event) => {
                                    if (!armedSessionId) return;
                                    const nextFocus = event.relatedTarget;
                                    if (
                                      nextFocus instanceof HTMLElement
                                      && nextFocus.hasAttribute('data-peer-session-id')
                                    ) {
                                      return;
                                    }
                                    if (hoverTargetSessionIdRef.current === member.sessionId) {
                                      hoverTargetSessionIdRef.current = null;
                                      hoverTargetKindRef.current = null;
                                      setHoverTargetSessionId(null);
                                      setHoverTargetKind(null);
                                    }
                                  }}
                                  onClick={(event) => handleCardClick(member, event)}
                                  className="peer-link-card flex w-full min-w-0 flex-col gap-1 rounded-xl border px-3.5 py-3 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                                >
                                  <div className="flex min-w-0 items-center gap-2 pr-4">
                                    {member.avatar ? (
                                      <BotAvatar bot={member.avatar} size="xs" />
                                    ) : (
                                      <Bot size={15} className="shrink-0" aria-hidden />
                                    )}
                                    <span
                                      className="min-w-0 flex-1 truncate text-14 font-semibold"
                                      title={formatMemberWithDisambiguator(member)}
                                    >
                                      {member.displayName}
                                    </span>
                                    {pairVisualState === 'pending_add' && (
                                      <span
                                        data-testid={`peer-link-card-badge-${member.workerId}`}
                                        className="shrink-0 rounded-full border border-[var(--status-info)] bg-[var(--surface-elevated)] px-1.5 py-0.5 text-11 font-medium text-[var(--status-info)]"
                                      >
                                        {`+ ${t('orca.peerLink.cardPendingAddBadge')}`}
                                      </span>
                                    )}
                                    {pairVisualState === 'pending_remove' && (
                                      <span
                                        data-testid={`peer-link-card-badge-${member.workerId}`}
                                        className="shrink-0 rounded-full border border-[var(--peer-pending-remove)] bg-[var(--surface-elevated)] px-1.5 py-0.5 text-11 font-medium text-[var(--peer-pending-remove)]"
                                      >
                                        {`− ${t('orca.peerLink.cardPendingRemoveBadge')}`}
                                      </span>
                                    )}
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
                                    <p className="mt-0.5 text-11 text-[var(--text-secondary)]">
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
                                    className="peer-link-port"
                                    data-testid={`peer-link-port-${member.workerId}`}
                                    aria-label={t('orca.peerLink.startWireAria', { name: formatMemberWithDisambiguator(member) })}
                                    aria-pressed={armedSessionId === member.sessionId}
                                    onPointerDown={(event) => handlePortPointerDown(member.sessionId, event)}
                                    onClick={(event) => handlePortClick(member.sessionId, event)}
                                  >
                                    <Plus size={14} aria-hidden />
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
                          data-ambiguous-hover={ambiguousWireHovered ? 'true' : undefined}
                          aria-hidden={wires.length === 0}
                        >
                          {wires.map((wire) => {
                            const wireLinkState = wire.visualState === 'saved'
                              ? 'saved'
                              : wire.visualState === 'pending_add'
                                ? 'pending-add'
                                : 'pending-remove';
                            const wireAriaLabel = wire.visualState === 'saved'
                              ? t('orca.peerLink.disconnectWireAria', {
                                  memberA: activeMember ? formatMemberWithDisambiguator(activeMember) : '',
                                  memberB: memberDisplay(wire.peerSessionId),
                                })
                              : wire.visualState === 'pending_add'
                                ? t('orca.peerLink.cancelPendingAddWireAria', {
                                    memberA: activeMember ? formatMemberWithDisambiguator(activeMember) : '',
                                    memberB: memberDisplay(wire.peerSessionId),
                                  })
                                : t('orca.peerLink.restorePendingRemoveWireAria', {
                                    memberA: activeMember ? formatMemberWithDisambiguator(activeMember) : '',
                                    memberB: memberDisplay(wire.peerSessionId),
                                  });
                            return (
                              <g key={wire.pairKey}>
                                <path
                                  d={wire.path}
                                  className="peer-link-wire-path"
                                  data-link-state={wireLinkState}
                                  data-hovered={hoveredWirePairKey === wire.pairKey ? 'true' : undefined}
                                />
                                {wire.visualState !== 'saved' && (
                                  <g aria-hidden data-testid={`peer-link-wire-badge-${wire.pairKey}`}>
                                    <circle
                                      cx={wire.badgePoint.x}
                                      cy={wire.badgePoint.y}
                                      r={7.5}
                                      className="peer-link-wire-badge-bg"
                                      data-link-state={wireLinkState}
                                    />
                                    <line
                                      x1={wire.badgePoint.x - 3.5}
                                      y1={wire.badgePoint.y}
                                      x2={wire.badgePoint.x + 3.5}
                                      y2={wire.badgePoint.y}
                                      className="peer-link-wire-badge-glyph"
                                      data-link-state={wireLinkState}
                                    />
                                    {wire.visualState === 'pending_add' && (
                                      <line
                                        x1={wire.badgePoint.x}
                                        y1={wire.badgePoint.y - 3.5}
                                        x2={wire.badgePoint.x}
                                        y2={wire.badgePoint.y + 3.5}
                                        className="peer-link-wire-badge-glyph"
                                        data-link-state={wireLinkState}
                                      />
                                    )}
                                  </g>
                                )}
                                <path
                                  d={wire.path}
                                  className="peer-link-wire-hit"
                                  data-testid={`peer-link-wire-${wire.pairKey}`}
                                  data-link-state={wireLinkState}
                                  role="button"
                                  tabIndex={-1}
                                  aria-label={wireAriaLabel}
                                  onMouseMove={(event) => {
                                    lastWirePointerRef.current = { x: event.clientX, y: event.clientY };
                                    if (armedSessionId) return;
                                    const picked = pickWireAt(event.clientX, event.clientY);
                                    if (picked === null) {
                                      setHoveredWirePairKey(wire.pairKey);
                                      setAmbiguousWireHovered(false);
                                      return;
                                    }
                                    if (picked.kind === 'hit') {
                                      setHoveredWirePairKey(picked.wire.pairKey);
                                      setAmbiguousWireHovered(false);
                                    } else if (picked.kind === 'ambiguous') {
                                      setHoveredWirePairKey(null);
                                      setAmbiguousWireHovered(true);
                                    } else {
                                      setHoveredWirePairKey(null);
                                      setAmbiguousWireHovered(false);
                                    }
                                  }}
                                  onMouseLeave={(event) => {
                                    const related = event.relatedTarget;
                                    if (related instanceof Element && related.closest('.peer-link-wire-hit')) {
                                      return;
                                    }
                                    setHoveredWirePairKey(null);
                                    setAmbiguousWireHovered(false);
                                  }}
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    if (armedSessionId) return;
                                    if (event.detail > 0) {
                                      const picked = pickWireAt(event.clientX, event.clientY);
                                      if (picked !== null) {
                                        if (picked.kind === 'ambiguous') {
                                          toast.info(t('orca.peerLink.ambiguousWireHint'));
                                        } else if (picked.kind === 'hit') {
                                          handleWireAction(picked.wire.peerSessionId);
                                        }
                                        return;
                                      }
                                    }
                                    handleWireAction(wire.peerSessionId);
                                  }}
                                />
                              </g>
                            );
                          })}
                        </svg>
                      )}
                    </section>
                  );
                })}
              </div>
            </div>
          </div>
        )}
      </div>

      <footer
        className="flex shrink-0 items-center justify-between gap-3 border-t border-[var(--border-default)] bg-[var(--surface)] px-5 py-3"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2.5 gap-y-1.5 text-12">
          {activeMember && (
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span
                className="max-w-[180px] truncate font-semibold text-[var(--text-primary)]"
                title={formatMemberWithDisambiguator(activeMember)}
              >
                {formatMemberWithDisambiguator(activeMember)}
              </span>
              <span
                className="shrink-0 text-[var(--text-secondary)] tabular-nums"
                data-testid="peer-link-effective-count"
              >
                {t('orca.peerLink.connectedCount', { count: activeMemberRelations.effectivePeers.length })}
              </span>
              {activeMemberRelations.savedPeers.length > 0 && (
                <span className="shrink-0 text-[var(--text-tertiary)]">
                  {t('orca.peerLink.clickWireToDisconnect')}
                </span>
              )}
              {(
                activeMemberRelations.savedPeers.length > 0
                || activeMemberRelations.pendingRemovePeers.length > 0
                || activeMemberRelations.pendingAddPeers.length > 0
              ) && (
                <div
                  ref={footerChipsContainerRef}
                  className="flex min-w-0 max-h-[54px] flex-wrap items-center gap-1.5 overflow-y-auto"
                >
                  {activeMemberRelations.savedPeers.map((peerSessionId) => (
                    <button
                      key={`saved-${peerSessionId}`}
                      ref={(node) => {
                        if (node) disconnectChipRefs.current.set(peerSessionId, node);
                        else disconnectChipRefs.current.delete(peerSessionId);
                      }}
                      type="button"
                      data-testid={`peer-link-chip-disconnect-${peerSessionId}`}
                      title={memberDisplay(peerSessionId)}
                      aria-label={t('orca.peerLink.disconnectWireAria', {
                        memberA: formatMemberWithDisambiguator(activeMember),
                        memberB: memberDisplay(peerSessionId),
                      })}
                      disabled={disabledExternally || saving}
                      onClick={(event) => handleAskDisconnect(peerSessionId, event.currentTarget)}
                      className="inline-flex max-w-[200px] items-center gap-1 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-0.5 text-11 text-[var(--text-secondary)] hover:border-[var(--error-fg)] hover:text-[var(--error-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      <Unlink2 size={11} className="shrink-0" aria-hidden />
                      <span className="truncate" title={memberDisplay(peerSessionId)}>
                        {memberDisplay(peerSessionId)}
                      </span>
                    </button>
                  ))}
                  {activeMemberRelations.pendingRemovePeers.map((peerSessionId) => (
                    <button
                      key={`pending-remove-${peerSessionId}`}
                      ref={(node) => {
                        if (node) restoreChipRefs.current.set(peerSessionId, node);
                        else restoreChipRefs.current.delete(peerSessionId);
                      }}
                      type="button"
                      data-testid={`peer-link-chip-restore-${peerSessionId}`}
                      title={memberDisplay(peerSessionId)}
                      aria-label={t('orca.peerLink.restorePendingRemoveWireAria', {
                        memberA: formatMemberWithDisambiguator(activeMember),
                        memberB: memberDisplay(peerSessionId),
                      })}
                      disabled={disabledExternally || saving}
                      onClick={() => handleRestorePendingRemove(peerSessionId)}
                      className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-dashed border-[var(--peer-pending-remove)] bg-[var(--surface-elevated)] px-2 py-0.5 text-11 text-[var(--peer-pending-remove)] hover:border-[var(--status-info)] hover:text-[var(--status-info)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      <RotateCcw size={11} className="shrink-0" aria-hidden />
                      <span className="truncate" title={memberDisplay(peerSessionId)}>
                        {`− ${memberDisplay(peerSessionId)} · ${t('orca.peerLink.cardPendingRemoveBadge')}`}
                      </span>
                    </button>
                  ))}
                  {activeMemberRelations.pendingAddPeers.map((peerSessionId) => (
                    <button
                      key={`pending-add-${peerSessionId}`}
                      ref={(node) => {
                        if (node) cancelAddChipRefs.current.set(peerSessionId, node);
                        else cancelAddChipRefs.current.delete(peerSessionId);
                      }}
                      type="button"
                      data-testid={`peer-link-chip-cancel-add-${peerSessionId}`}
                      title={memberDisplay(peerSessionId)}
                      aria-label={t('orca.peerLink.cancelPendingAddWireAria', {
                        memberA: formatMemberWithDisambiguator(activeMember),
                        memberB: memberDisplay(peerSessionId),
                      })}
                      disabled={disabledExternally || saving}
                      onClick={() => handleCancelPendingAdd(peerSessionId)}
                      className="inline-flex max-w-[220px] items-center gap-1 rounded-full border border-dashed border-[var(--status-info)] bg-[var(--surface-elevated)] px-2 py-0.5 text-11 text-[var(--status-info)] hover:border-[var(--error-fg)] hover:text-[var(--error-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
                    >
                      <X size={11} className="shrink-0" aria-hidden />
                      <span className="truncate" title={memberDisplay(peerSessionId)}>
                        {`+ ${memberDisplay(peerSessionId)} · ${t('orca.peerLink.cardPendingAddBadge')}`}
                      </span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {isDirty && draftSummaryText && (
            <span
              className="shrink-0 font-medium text-[var(--status-info)] tabular-nums"
              data-testid="peer-link-draft-summary"
              data-added={connectCount}
              data-removed={disconnectCount}
              data-scope={hasOtherMemberChanges ? 'team' : 'member'}
            >
              {draftSummaryText}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <Button
            ref={undoButtonRef}
            type="button"
            size="md"
            variant="secondary"
            data-testid="peer-link-undo"
            disabled={draft.undoStack.length === 0 || saving || disabledExternally}
            onClick={() => {
              if (disabledExternallyRef.current || savingRef.current) return;
              if (armedSessionId || dragStateRef.current) cancelWire();
              const nextDraft = undoPeerLinkDraft(draftRef.current);
              if (
                document.activeElement === undoButtonRef.current
                && nextDraft.undoStack.length === 0
              ) {
                draftFocusIntentRef.current = { kind: 'undo_emptied' };
              }
              reconcileDraftConflictsAfterLocalEdit(nextDraft);
              setSaveError(null);
            }}
          >
            <Undo2 size={14} aria-hidden />
            {t('orca.peerLink.undo')}
          </Button>
          {isDirty && (
            <Button
              ref={cancelButtonRef}
              type="button"
              size="md"
              variant="secondary"
              data-testid="peer-link-cancel"
              disabled={saving}
              onClick={(event) => requestLeave(onReturnToTeam, event.currentTarget)}
            >
              {t('orca.peerLink.cancelEdit')}
            </Button>
          )}
          <Button
            ref={saveButtonRef}
            type="button"
            size="md"
            variant="cta"
            palette="confirmation"
            data-testid="peer-link-save"
            loading={saving}
            disabled={!isDirty || saving || disabledExternally || loading}
            onClick={(event) => {
              pendingAfterSaveRef.current = null;
              void beginSaveFlow(false, null, event.currentTarget);
            }}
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
        restoreFocusTarget={restoreDisconnectFocusTarget}
        onOpenChange={(next) => {
          if (!next) {
            disconnectPreviewReqSeqRef.current += 1;
            pendingDisconnectRef.current = null;
            setPendingDisconnect(null);
          }
        }}
        title={t('orca.peerLink.disconnectDialogTitle')}
        describeContent
        content={(
          <p className="text-base text-[var(--confirm-desc)]">
            {renderNonBreakingCounts(disconnectDialogDescription)}
          </p>
        )}
        cancelText={t('orca.peerLink.keepConnected')}
        confirmText={t('orca.peerLink.confirmDisconnect')}
        confirmVariant="destructive"
        onConfirm={confirmDisconnectInDraft}
      />

      <ConfirmDialog
        open={saveConfirmOpen}
        restoreFocusTarget={restoreSaveConfirmFocusTarget}
        onOpenChange={(next) => {
          if (!next && !saving && !savingRef.current) {
            clearSaveConfirmState({ restorePreOverride: true });
            pendingAfterSaveRef.current = null;
          }
        }}
        title={t('orca.peerLink.saveDialogTitle')}
        cancelText={t('orca.peerLink.cancelEdit')}
        confirmText={t('orca.peerLink.confirmSave')}
        showCloseButton
        maxWidth={500}
        loading={saving}
        onConfirm={() => void executeSave()}
        content={(() => {
          const saveImpactByPair = new Map(displayedSaveImpacts.map((impact) => [impact.pairKey, impact]));
          const firstImpactPairKey = displayedSaveChanges.find((change) => {
            const kind = classifyPeerLinkSaveChangeKind({
              change,
              baselineByPair: saveDialogBaseline,
              overrideUpgradeKeys: confirmedOverrideUpgradeKeys,
            });
            return kind === 'disconnect' && saveImpactByPair.has(change.pairKey);
          })?.pairKey ?? null;
          return (
            <div className="peer-link-save-preview space-y-3 text-13" data-testid="peer-link-save-preview">
              <ul className="space-y-2 rounded-lg border border-[var(--border-default)] bg-[var(--surface)] p-3">
                {displayedSaveChanges.map((change) => {
                  const saveKind = classifyPeerLinkSaveChangeKind({
                    change,
                    baselineByPair: saveDialogBaseline,
                    overrideUpgradeKeys: confirmedOverrideUpgradeKeys,
                  });
                  const badgeText = saveKind === 'add'
                    ? t('orca.peerLink.actionConnectBadge')
                    : saveKind === 'disconnect'
                      ? t('orca.peerLink.actionDisconnectBadge')
                      : saveKind === 'keep_connected_user_override'
                        ? t('orca.peerLink.actionKeepConnectedOverrideBadge')
                        : t('orca.peerLink.actionKeepDisconnectedOverrideBadge');
                  const overrideNote = saveKind === 'keep_connected_user_override'
                    ? t('orca.peerLink.actionKeepConnectedOverrideNote')
                    : saveKind === 'keep_disconnected_user_override'
                      ? t('orca.peerLink.actionKeepDisconnectedOverrideNote')
                      : null;
                  const pairImpact = saveKind === 'disconnect' ? saveImpactByPair.get(change.pairKey) : undefined;
                  const impactRows: ReactNode[] = [];
                  if (pairImpact) {
                    const uncertainCount = pairImpact.uncertainCount ?? 0;
                    if (pairImpact.incomplete && pairImpact.pendingCount > 0) {
                      impactRows.push(
                        <li key={`${pairImpact.pairKey}-incomplete`}>
                          {renderNonBreakingCounts(t('orca.peerLink.saveImpactIncompleteItem', {
                            count: pairImpact.pendingCount,
                          }))}
                        </li>,
                      );
                    } else if (pairImpact.incomplete) {
                      impactRows.push(
                        <li key={`${pairImpact.pairKey}-incomplete-zero`}>
                          {renderNonBreakingCounts(t('orca.peerLink.saveImpactIncompleteZeroItem'))}
                        </li>,
                      );
                    } else if (pairImpact.pendingCount > 0) {
                      impactRows.push(
                        <li key={`${pairImpact.pairKey}-pending`}>
                          {renderNonBreakingCounts(t('orca.peerLink.saveImpactItem', {
                            count: pairImpact.pendingCount,
                          }))}
                        </li>,
                      );
                    }
                    if (uncertainCount > 0) {
                      impactRows.push(
                        <li key={`${pairImpact.pairKey}-uncertain`}>
                          {renderNonBreakingCounts(t('orca.peerLink.saveImpactUncertainItem', {
                            count: uncertainCount,
                          }))}
                        </li>,
                      );
                    }
                    if (pairImpact.consumingCount > 0) {
                      impactRows.push(
                        <li key={`${pairImpact.pairKey}-consuming`}>
                          {renderNonBreakingCounts(t('orca.peerLink.saveImpactConsumingItem', {
                            count: pairImpact.consumingCount,
                          }))}
                        </li>,
                      );
                    }
                  }
                  return (
                    <li
                      key={change.pairKey}
                      data-save-kind={saveKind}
                      className="flex flex-col gap-1"
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="min-w-0 flex-1 break-words font-medium text-[var(--text-primary)]">
                          {`${memberDisplay(change.memberASessionId)} ↔ ${memberDisplay(change.memberBSessionId)}`}
                        </span>
                        <Badge
                          tone={saveKind === 'add' || saveKind === 'keep_connected_user_override' ? 'accent' : 'outline'}
                          className="shrink-0 text-11"
                        >
                          {badgeText}
                        </Badge>
                      </div>
                      {overrideNote && (
                        <p className="text-11 text-[var(--text-secondary)]">
                          {overrideNote}
                        </p>
                      )}
                      {impactRows.length > 0 && (
                        <div
                          role="status"
                          data-testid={
                            change.pairKey === firstImpactPairKey
                              ? 'peer-link-disconnect-impact-warning'
                              : `peer-link-pair-impact-${change.pairKey}`
                          }
                          data-pair-impact={change.pairKey}
                          className="mt-0.5 flex items-start gap-1.5 rounded-lg border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-2 text-12 text-[var(--text-primary)]"
                        >
                          <AlertTriangle
                            size={14}
                            className="mt-0.5 shrink-0 text-[var(--peer-pending-remove)]"
                            aria-hidden
                          />
                          <ul className="min-w-0 flex-1 space-y-0.5">
                            {impactRows}
                          </ul>
                        </div>
                      )}
                    </li>
                  );
                })}
              </ul>

              <p className="text-12 text-[var(--text-secondary)]">
                {hasOwnershipOverrideInSave
                  ? t('orca.peerLink.saveDialogAssuranceWithPriority')
                  : t('orca.peerLink.saveDialogAssurance')}
              </p>
            </div>
          );
        })()}
      />

      <ConfirmDialog
        open={Boolean(leaveGuardAction)}
        restoreFocusTarget={restoreLeaveGuardFocusTarget}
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
          const clean = createPeerLinkDraft(latestServerLinksRef.current);
          draftRef.current = clean;
          setDraft(clean);
          conflictsRef.current = [];
          setConflicts([]);
          setConflictReverifyNotice(null);
          next?.();
        }}
        onConfirm={() => {
          const next = leaveGuardAction;
          setLeaveGuardAction(null);
          pendingAfterSaveRef.current = next;
          void beginSaveFlow(false);
        }}
      />

      <ConfirmDialog
        open={reloadConfirmOpen}
        restoreFocusTarget={restoreReloadConfirmFocusTarget}
        onOpenChange={(next) => {
          if (!next) setReloadConfirmOpen(false);
        }}
        title={t('orca.peerLink.reloadConfirmTitle')}
        description={t('orca.peerLink.reloadConfirmBody', { count: deltaChanges.length })}
        cancelText={t('orca.peerLink.continueEditing')}
        confirmText={t('orca.peerLink.reloadConfirmAction')}
        confirmVariant="destructive"
        onConfirm={() => {
          setReloadConfirmOpen(false);
          pendingAfterSaveRef.current = null;
          void loadInitialLinks();
        }}
      />
    </div>
  );
}
