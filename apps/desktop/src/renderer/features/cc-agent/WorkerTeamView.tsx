import { requiresFullAccessConfirmation } from '@cindy/maker-shared/permission-mode';
import * as Dialog from '@radix-ui/react-dialog';
import { Archive, ArrowUp, Bot, ChevronDown, Clock3, Folder, GitBranch, MessageSquareText, Network, Plus, SquareTerminal, TriangleAlert, UserCheck, Users, Waypoints, X } from 'lucide-react';
import { cloneElement, useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type ComponentType, type CSSProperties, type Dispatch, type ReactElement, type ReactNode, type Ref, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { permissionModeIcon } from '@/components/new-chat/permissionModeIcon';
import { selfDeviceName } from '@/components/settings/deviceLabels';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select } from '@/components/ui/select';
import { Tip, Tooltip } from '@/components/ui/tooltip';
import { BotAvatar, type BotAvatarProps } from '@/features/bots/BotAvatar';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { PlatformGlyph } from '@/features/remote-connection-v2/PlatformGlyph';
import { protocolKindLabel, type ProtocolKind } from '@/features/remote-connection-v2/topologyPresentation';
import { useCachedLocalWorkerHostCapabilities } from '@/hooks/useAgentCapabilities';
import { useReducedMotion } from '@/hooks/useReducedMotion';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent } from '@/contexts/dataOwnerGeneration';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useExistingWorkerRuntime, type WorkerRuntimeAccess } from './useExistingWorkerRuntime';
import { useOrcaPeerCollabSettings } from './useOrcaPeerCollabSettings';
import { buildPeerLinkMembers, resolvePeerOrchestrationEntryEligibility } from './orcaPeerLinkDraft';
import { OrcaPeerLinkOrchestrator } from './OrcaPeerLinkOrchestrator';
import { useWorkerRuntimeFields } from './ExistingWorkerRuntimeFields';
import { ExistingWorkerEditor } from './ExistingWorkerEditor';
import { validateWorkerIdentityDraft, workerIdentityDraftFields, type SaveWorkerIdentity, type WorkerIdentityDraft } from './workerIdentityEdit';
import { existingWorkerTeamIdentities, planWorkerTeamNames } from './workerLabel';
import { formatWorkerModelName, selectedWorkerModelId, useWorkerModelName } from './workerModelName';
import { isExpandedModelGroupId } from '../../../shared/modelGroups';
import { pathBasename } from './sidebar/sessionWorktreeInfo';
import './worker-team-view.css';
import { cn } from '@/lib/utils';
import { TeamCreationSpinner, type WorkerTeamCreationProgress } from './OrcaTeamEnableProgress';
import { WorkerMemberField, WorkerRoleField, type SelectableCompanion } from './WorkerFormFields';
import { orcaTeamEngineName } from './OrcaTeamEngineMark';
import { WorkerModelSourceMark } from './WorkerModelSourceMark';
import { SidebarRightStatusIndicator } from './sidebar/SidebarRightStatusIndicator';
import { useTeamMemberLiveStatus } from './teamMemberLiveStatus';
import { useWorkerTeamDeviceMotion } from './useWorkerTeamDeviceMotion';
import type { WorkerTeamEditorProps, WorkerTeamTaskVoice } from './WorkerTeamMemberFields';
import { FavoriteStar, TeamFavoriteRows, useWorkerTeamFavorites } from './WorkerTeamFavorites';
import {
  restoreWorkerTeamFavoriteMember,
  unavailableFavoriteMemberFields,
  workerTeamDraftSignature,
  type FavoriteMemberField,
  type WorkerTeamFavoritesContext,
} from './workerTeamFavoriteDraft';
import { resolveCompanionWorkerRole, resolveWorkerDraftRole, unsupportedSshWorkerModel, type WorkerDraftValues, type WorkerMemberDraft } from './workerFormDraft';
import type { WorkerTeamDraftScope } from './workerTeamDraftMemory';
import { BUILTIN_WORKER_ROLES, resolveCustomWorkerRole } from './workerTemplates';
import {
  WORKER_TEAM_TEMPLATES,
  workerTeamMemberDraft,
  type WorkerTeamCanvas,
  type WorkerTeamDevice,
  type WorkerTeamDraft,
  type WorkerTeamExistingMember,
  type WorkerTeamLimits,
  type WorkerTeamMemberPermission,
  type WorkerTeamMemberSeed,
} from './workerTeamDraft';

type TemplateId = (typeof WORKER_TEAM_TEMPLATES)[number]['id'];
type StoppedTask = { id: string; initialTask: string };

const TEAM_ADD_POPOVER_CLASS = 'z-modal-popover-nested max-h-[var(--radix-popover-content-available-height)] w-[520px] max-w-[var(--radix-popover-content-available-width)] overflow-y-auto overscroll-contain rounded-xl p-5';
const TEAM_POPOVER_CLASS = 'z-modal-popover-nested max-h-[var(--radix-popover-content-available-height)] w-[min(340px,calc(100vw-32px))] overflow-y-auto overscroll-contain';

const TEAM_LEAD_CONNECTOR_HEIGHT = 40;
const TEAM_LEAD_CONNECTOR_PATH = `M1 0v${TEAM_LEAD_CONNECTOR_HEIGHT}`;
const deviceCountBySession = new Map<string, number>();
const MAX_DEVICE_LAYOUTS = 32;

function subscribeTeamViewport(callback: () => void) {
  window.addEventListener('resize', callback);
  return () => window.removeEventListener('resize', callback);
}

function isNarrowTeamViewport() {
  return window.innerWidth < 720;
}

function isComposing(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}

function preventCompositionEscape(event: KeyboardEvent) {
  if (isComposing(event)) event.preventDefault();
}

function voiceIsBusy(voice: WorkerTeamTaskVoice | null) {
  const state = voice?.getState();
  return state === 'listening' || state === 'submitting' || state === 'refining';
}

function memberColumns(count: number) {
  return Math.max(1, Math.ceil(count / 3));
}

function fitsTeamSize(limits: WorkerTeamLimits | null, size: number) {
  return limits !== null && limits.activeCount + size <= limits.hardLimit;
}

function updateStoppedTask(members: readonly WorkerMemberDraft[], stopped: StoppedTask | undefined) {
  return stopped ? members.map((member) => member.id === stopped.id && member.values.initialTask !== stopped.initialTask
    ? { ...member, values: { ...member.values, initialTask: stopped.initialTask } }
    : member) : members;
}

export interface WorkerTeamViewProps {
  open: boolean;
  onClose: () => void;
  lead: WorkerTeamCanvas['lead'];
  draft: WorkerTeamDraft;
  existingMembers?: readonly WorkerTeamExistingMember[];
  existingTeamId?: string;
  existingMemberRuntime?: WorkerRuntimeAccess;
  identityReadOnlyReason?: string;
  onSaveExistingMember?: SaveWorkerIdentity;
  occupiedLabels?: readonly string[];
  onArchiveExistingMember?: (workerId: string) => void;
  archivingExistingMember?: boolean;
  existingMemberHostId?: string;
  existingLeadSessionId?: string;
  sshRemote?: boolean;
  onOpenExistingMemberSession?: (workerId: string) => void;
  draftMemoryScope?: WorkerTeamDraftScope | null;
  onDraftChange: Dispatch<SetStateAction<WorkerTeamDraft>>;
  devices: readonly WorkerTeamDevice[];
  devicesReady?: boolean;
  roles: readonly string[];
  removeRole?: (role: string) => Promise<void>;
  companions: readonly SelectableCompanion[];
  limits: WorkerTeamLimits | null;
  onOpenLimitSettings?: (runningRunId?: string) => void;
  restoreMember: (seed: WorkerTeamMemberSeed) => WorkerDraftValues;
  changeRole: (draft: WorkerDraftValues, role: string) => WorkerDraftValues;
  validateMember: (draft: WorkerDraftValues, id: string) => boolean;
  memberWarning?: (id: string) => string | undefined;
  memberNeedsGoal?: (id: string) => boolean;
  memberError?: (id: string) => string | undefined;
  memberNotice?: (id: string) => string | undefined;
  modelLabel: (draft: WorkerDraftValues, id: string) => string | undefined;
  projectName?: (id: string) => string | undefined;
  worktreeBranch?: (id: string) => string | undefined;
  engineName?: (id: string) => string | undefined;
  memberPermission?: (id: string) => WorkerTeamMemberPermission | undefined;
  Editor: ComponentType<WorkerTeamEditorProps>;
  favoritesContext?: WorkerTeamFavoritesContext;
  onSubmit: (members: readonly WorkerMemberDraft[], displayNames: readonly string[]) => void;
  title?: string;
  submitLabel?: string;
  submitHint?: string;
  onCancelEmpty?: () => void;
  headerControls?: (afterVoice: (action: () => void) => void) => ReactNode;
  prepareAllMembers?: boolean;
  autoOpenAddMember?: boolean;
  activeCreationDeviceIds?: ReadonlySet<string | null>;
  memberStatus?: ReadonlyMap<string, ReactNode>;
  progress?: WorkerTeamCreationProgress;
}

interface TeamMemberCard {
  member: WorkerMemberDraft;
  name: string;
  model?: string;
  projectName?: string;
  worktreeBranch?: string;
  companion: SelectableCompanion | null;
  avatar?: BotAvatarProps['bot'];
  engineName?: string;
  followsCompanionModel?: boolean;
  permission?: WorkerTeamMemberPermission;
  favoriteIssues: readonly FavoriteMemberField[];
  validationWarning?: string;
  valid: boolean;
  warning?: string;
  error?: string;
  notice?: string;
}

function AppendTeamSubtitle({ lead, existing, pending }: { lead: string; existing: string; pending?: string }) {
  const subtitle = useRef<HTMLParagraphElement>(null);
  const counts = useRef<HTMLSpanElement>(null);
  const [showLead, setShowLead] = useState(true);

  useEffect(() => {
    const row = subtitle.current;
    const countText = counts.current;
    if (!row || !countText || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const parsedFont = Number.parseFloat(getComputedStyle(row).fontSize);
      const font = Number.isFinite(parsedFont) ? parsedFont : 12;
      setShowLead(row.clientWidth - countText.scrollWidth >= font * 3.5 + 8);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(row);
    observer.observe(countText);
    return () => observer.disconnect();
  }, []);

  return (
    <p ref={subtitle} className="flex min-w-0 items-baseline gap-1 whitespace-nowrap text-12 text-[var(--text-secondary)]">
      {lead.trim() && showLead && <>
        <span className="min-w-0 truncate" title={lead}>{lead}</span>
        <span className="shrink-0" aria-hidden>·</span>
      </>}
      <span ref={counts} className="shrink-0 tabular-nums">{existing}{pending ? ` · ${pending}` : ''}</span>
    </p>
  );
}

export function WorkerTeamView({
  open, onClose, lead, draft, existingMembers, existingTeamId, onSaveExistingMember, existingMemberRuntime, identityReadOnlyReason, occupiedLabels = [], existingMemberHostId, existingLeadSessionId, sshRemote, onOpenExistingMemberSession, draftMemoryScope = null, onDraftChange, devices, devicesReady = true, roles, removeRole, companions, limits, onOpenLimitSettings,
  restoreMember, changeRole, validateMember, memberWarning, memberNeedsGoal, memberError, memberNotice, modelLabel, projectName, worktreeBranch, engineName, memberPermission, Editor, favoritesContext, onSubmit, title, headerControls,
  onArchiveExistingMember, archivingExistingMember = false, prepareAllMembers = false, submitLabel, submitHint, onCancelEmpty, autoOpenAddMember = false, activeCreationDeviceIds, memberStatus, progress,
}: WorkerTeamViewProps) {
  const { t } = useTranslation();
  const reducedMotion = useReducedMotion();
  const deviceGrid = useWorkerTeamDeviceMotion(reducedMotion);
  const idPrefix = useId();
  const nextId = useRef(0);
  const [selectedExistingId, setSelectedExistingId] = useState<string | null>(null);
  const [identityFields, setIdentityFields] = useState<WorkerIdentityDraft | null>(null);
  const [identityError, setIdentityError] = useState<string>();
  const [identitySaving, setIdentitySaving] = useState(false);
  const [identitySaved, setIdentitySaved] = useState(false);
  const [partiallySaved, setPartiallySaved] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [leaveExisting, setLeaveExisting] = useState<(() => void) | null>(null);
  const identityRequest = useRef<object | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editorScrollRequest, setEditorScrollRequest] = useState<{ memberId: string } | null>(null);
  const teamScrollRef = useRef<HTMLDivElement>(null);
  const editorHeadingRef = useRef<HTMLDivElement>(null);
  const [templateSelection, setTemplateSelection] = useState<{ id: TemplateId; signature: string } | 'blank' | null>(null);
  const templateId = templateSelection === 'blank' ? (draft.members.length === 0 ? templateSelection : undefined) : templateSelection?.id;
  const [settlingVoice, setSettlingVoice] = useState(false);
  const [favoritesMenuOpen, setFavoritesMenuOpen] = useState(false);
  const [favoriteRemoval, setFavoriteRemoval] = useState<{
    id: string;
    name: string;
    revision: number;
    isCurrent: () => boolean;
  } | null>(null);
  const confirmingFavoriteRemoval = useRef(false);
  const favoriteRemovalTrigger = useRef<HTMLButtonElement | null>(null);
  const [addDeviceId, setAddDeviceId] = useState<string | null>();
  const localAddTriggerRef = useRef<HTMLButtonElement>(null);
  const [dialogContent, setDialogContent] = useState<HTMLDivElement | null>(null);
  const [autoAddPending, setAutoAddPending] = useState(false);
  const [peerOrchestrationOpen, setPeerOrchestrationOpen] = useState(false);
  const openedPeerTeamIdentityRef = useRef<string | null>(null);
  const peerLinkEscapeRef = useRef<(() => boolean) | null>(null);
  const peerLinkCloseGuardRef = useRef<((afterLeave: () => void) => void) | null>(null);
  const savedTeamScrollTopRef = useRef(0);
  const settlingVoiceRef = useRef(false);
  const settlingDraftScope = useRef<(() => boolean) | undefined>(undefined);
  const voiceRef = useRef<WorkerTeamTaskVoice>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const progressRef = useRef<HTMLElement | null>(null);
  const showingProgress = Boolean(progress);
  const deviceDirectory = useDeviceLinkDeviceList();
  const authDeviceId = useCurrentAuthDeviceId();
  const localLabel = t('orca.createWorker.thisComputer');
  const leadLocation = lead.computer?.isCurrent === false ? lead.computer.name : localLabel;
  const peerCollab = useOrcaPeerCollabSettings(
    Boolean(open && existingTeamId && existingLeadSessionId && !showingProgress),
  );
  const peerOrchestrationEntry = resolvePeerOrchestrationEntryEligibility({
    peerCollabEffectiveEnabled: Boolean(peerCollab.settings?.effectiveEnabled),
    existingTeamId,
    existingLeadSessionId,
    showingProgress,
    existingMemberCount: existingMembers?.length ?? 0,
    existingMemberHostId,
    leadComputerIsCurrent: lead.computer?.isCurrent,
    leadComputerName: lead.computer?.name || leadLocation,
    authDeviceId,
    deviceDirectory,
    devicesReady,
    sshRemote: sshRemote === true || favoritesContext?.sshRemote === true,
  });
  const currentPeerTeamIdentity = existingTeamId && existingLeadSessionId
    ? JSON.stringify([existingTeamId, existingLeadSessionId, existingMemberHostId ?? null])
    : null;
  const canOpenPeerOrchestration = peerOrchestrationEntry.status === 'allowed';
  const keepPeerOrchestrationMounted = Boolean(
    peerOrchestrationOpen
    && currentPeerTeamIdentity !== null
    && openedPeerTeamIdentityRef.current === currentPeerTeamIdentity
    && (peerOrchestrationEntry.status === 'allowed' || peerOrchestrationEntry.status === 'resolving'),
  );
  const showPeerOrchestrationMemberSlot =
    peerOrchestrationEntry.status === 'allowed'
    || peerOrchestrationEntry.status === 'remote_lead'
    || peerOrchestrationEntry.status === 'unsupported_ssh';
  const loadingDevices = !devicesReady && !showingProgress;
  const deviceScope = JSON.stringify([
    draftMemoryScope?.key ?? [getDataOwnerGeneration(), lead.name],
    existingMemberHostId ?? lead.computer?.isCurrent ?? true,
  ]);
  const loadedDevices = useRef<{
    scope: string;
    devices: readonly WorkerTeamDevice[];
    members: WeakMap<WorkerMemberDraft, { companion: SelectableCompanion | null; warning?: string }>;
  } | null>(null);
  const previous = open && loadingDevices && loadedDevices.current?.scope === deviceScope ? loadedDevices.current : undefined;
  const previousDevices = previous?.devices;
  const initialDeviceLoading = loadingDevices && previousDevices === undefined;
  const displayedDevices = previousDevices ?? devices;
  const creatingTeam = progress?.running ?? Boolean(activeCreationDeviceIds?.size);
  const creatingDevices = progress?.activeCreationDeviceIds ?? activeCreationDeviceIds;
  const leadName = progress?.leadTitle ?? lead.name;
  useEffect(() => {
    if (showingProgress) progressRef.current?.focus({ preventScroll: true });
  }, [showingProgress]);
  useEffect(() => {
    if (!open) {
      setSelectedId(null);
      setFavoritesMenuOpen(false);
      setFavoriteRemoval(null);
      setAddDeviceId(undefined);
      setAutoAddPending(false);
      openedPeerTeamIdentityRef.current = null;
      setPeerOrchestrationOpen(false);
    }
  }, [open]);
  useEffect(() => {
    if (peerOrchestrationOpen && !keepPeerOrchestrationMounted) {
      openedPeerTeamIdentityRef.current = null;
      setPeerOrchestrationOpen(false);
    }
  }, [keepPeerOrchestrationMounted, peerOrchestrationOpen]);
  const roleChoices = [...new Set([...roles, ...draft.customRoles])];
  const builtinRoleName = (role: string) => t(`orca.createWorker.templates.${role}.name`);
  const roleLabel = (role: string) => BUILTIN_WORKER_ROLES.includes(role) ? builtinRoleName(role) : role;
  const deviceById = new Map(devices.map((device) => [device.deviceId, device]));
  const companionByKey = new Map(companions.map((companion) => [companion.key, companion]));
  const previousMember = (member: WorkerMemberDraft) => {
    const { executionDeviceId } = member.values;
    return executionDeviceId && !deviceById.has(executionDeviceId) ? previous?.members.get(member) : undefined;
  };
  const memberName = ({ values }: WorkerMemberDraft) => {
    const selected = values.selectedBotKey ? companionByKey.get(values.selectedBotKey) : undefined;
    if (selected) return selected.name.trim() || resolveCompanionWorkerRole(selected);
    if (values.selectedBotKey) return t('orca.teamView.companionUnavailable');
    return values.selectedRole ? roleLabel(values.selectedRole) : values.customRole;
  };
  const memberIdentities = draft.members.map((member) => {
    const { id, values } = member;
    const companion = values.selectedBotKey ? companionByKey.get(values.selectedBotKey) ?? previousMember(member)?.companion : undefined;
    return {
      workerId: id,
      role: resolveWorkerDraftRole(values, companion ?? null, builtinRoleName),
      ...(values.selectedBotKey ? { bot: { name: companion?.name ?? t('orca.teamView.companionUnavailable') } } : {}),
    };
  });
  const { names, existingNames } = planWorkerTeamNames(memberIdentities, existingWorkerTeamIdentities(existingMembers), occupiedLabels, t);
  const sshFavorites = favoritesContext?.sshRemote === true;
  const localFavoritesHost = favoritesContext?.leadIsOnCurrentComputer ?? (lead.computer?.isCurrent === true);
  const needsLocalCapabilities = localFavoritesHost && !sshFavorites
    && favoritesContext?.capabilities?.supportsOrcaWorkerProject === undefined;
  const cachedHostCapabilities = useCachedLocalWorkerHostCapabilities(open && needsLocalCapabilities);
  const effectiveFavoritesContext = localFavoritesHost ? {
    ...favoritesContext,
    leadIsOnCurrentComputer: true,
    capabilities: needsLocalCapabilities ? cachedHostCapabilities : favoritesContext?.capabilities ?? null,
  } : favoritesContext;
  const favorites = useWorkerTeamFavorites({
    open,
    memoryScope: draftMemoryScope,
    context: effectiveFavoritesContext,
    members: draft.members,
    appending: existingMembers !== undefined,
    updateMembers: (update) => onDraftChange((current) => {
      const members = update(current.members);
      return members === current.members ? current : { ...current, members };
    }),
    setupName: (members) => members.map(memberName).join(' + '),
    companionByKey,
    validateMember: ({ id, values }) => validateMember(values, id),
    memberAvailable: ({ values }) => unavailableFavoriteMemberFields(values, devices, companions, { sshRemote: sshFavorites }).length === 0,
    deviceAvailable: (deviceId) => {
      const device = deviceById.get(deviceId);
      return device?.online === true && device.supported;
    },
  });
  const memberIssue = (issues: readonly FavoriteMemberField[]) => issues.length
    ? issues.map((field) => t(`orca.teamView.favorites.fix.${field}`)).join(' ')
    : t('orca.teamView.invalidMember');

  const cards: TeamMemberCard[] = draft.members.map((member, index) => {
    const { values } = member;
    const companion = values.selectedBotKey ? companionByKey.get(values.selectedBotKey) ?? null : null;
    const presentation = progress?.canvas?.members[member.id];
    if (presentation) {
      return { member, companion, ...presentation, ...progress?.memberDisplay?.get(member.id), favoriteIssues: [], valid: true };
    }
    const device = values.executionDeviceId ? deviceById.get(values.executionDeviceId) : undefined;
    const deviceAvailable = values.executionDeviceId === null || !!(device?.online && device.supported);
    const companionAvailable = !values.selectedBotKey || (
      companion?.supported === true && companion.deviceId === values.executionDeviceId
      && (companion.kind === 'local' || device?.supportsCompanionWorker === true)
    );
    const missingRole = !values.selectedBotKey && !memberIdentities[index].role.trim();
    const validDraft = !missingRole && validateMember(values, member.id);
    const projectIssues = favorites.getIssues(member);
    const issuesFor = (computers: readonly WorkerTeamDevice[], choices: readonly SelectableCompanion[]) => favorites.available
      ? [...projectIssues, ...unavailableFavoriteMemberFields(values, computers, choices, { sshRemote: sshFavorites })]
      : [...projectIssues];
    const favoriteIssues = issuesFor(devices, companions);
    const invalidSettings = !missingRole && !values.awaitingRolePreferences && !validDraft;
    if (sshFavorites && invalidSettings && !favoriteIssues.length && unsupportedSshWorkerModel(values)) favoriteIssues.push('model');
    const validationWarning = invalidSettings && !favoriteIssues.length && deviceAvailable && companionAvailable
      ? memberNeedsGoal?.(member.id) ? t('orca.createWorker.companionGoalRequired') : memberWarning?.(member.id)
      : undefined;
    const valid = validDraft && deviceAvailable && companionAvailable && !favoriteIssues.length;
    const display = previousMember(member);
    let warning = valid ? undefined : memberIssue(favoriteIssues);
    if (display) {
      const companionMismatch = companion && (!companion.supported || companion.deviceId !== values.executionDeviceId);
      const displayedCompanions = !companion && display.companion ? [display.companion] : companions;
      warning = projectIssues.length || companionMismatch
        ? memberIssue(issuesFor(displayedDevices, displayedCompanions))
        : display.warning;
    }
    const pendingRoleWarning = values.awaitingRolePreferences && deviceAvailable && companionAvailable && !favoriteIssues.length;
    if (!display && !favoriteIssues.length) {
      if (pendingRoleWarning) warning = undefined;
      else if (!valid) warning = validationWarning ?? warning;
    }
    return {
      member,
      name: missingRole ? '' : progress?.memberDisplay?.get(member.id)?.name ?? names[index],
      model: progress?.memberDisplay?.get(member.id)?.model ?? modelLabel(values, member.id),
      permission: memberPermission?.(member.id),
      projectName: projectName?.(member.id),
      worktreeBranch: worktreeBranch?.(member.id),
      companion,
      favoriteIssues,
      validationWarning,
      valid,
      warning,
      error: missingRole ? t('orca.teamView.chooseRole') : memberError?.(member.id),
      notice: memberNotice?.(member.id),
    };
  });
  useEffect(() => {
    if (!open || showingProgress || loadedDevices.current?.scope !== deviceScope) loadedDevices.current = null;
    if (!open || showingProgress || !devicesReady) return;
    loadedDevices.current = {
      scope: deviceScope,
      devices,
      members: new WeakMap(cards.map(({ member, companion, warning }) => [member, { companion, warning }])),
    };
  }, [open, deviceScope, devicesReady, showingProgress, devices, cards]);
  const selected = cards.find(({ member }) => member.id === selectedId);
  const companionPending = !!(selected && !selected.companion && !selected.warning && previousMember(selected.member)?.companion);
  const existing = !showingProgress ? existingMembers?.find(member => member.id === selectedExistingId) : undefined;
  const runtimeEditor = useExistingWorkerRuntime(open && existing ? existingMemberRuntime : undefined, existing?.id);
  const narrowSaveBar = useSyncExternalStore(subscribeTeamViewport, isNarrowTeamViewport);
  const controls = useWorkerRuntimeFields(existing, runtimeEditor, existingMemberHostId);
  const { runtimeDirty, permissionDirty } = runtimeEditor;
  const settingsDirty = runtimeDirty || permissionDirty;
  const savingExisting = identitySaving || !!runtimeEditor.saving;
  const baseline = existing?.identity;
  const identityDraft = identityFields?.memberId === existing?.id ? identityFields : null;
  const editFields = onSaveExistingMember && baseline ? workerIdentityDraftFields(identityDraft, baseline) : null;
  const identityValidation = identityDraft && baseline ? validateWorkerIdentityDraft(identityDraft, baseline) : null;
  const identityDirty = !!identityValidation && Object.keys(identityValidation.patch).length > 0;
  const identityInvalid = !!(identityValidation?.invalidRole || identityValidation?.invalidLabel);
  const identityConflict = !!(identityValidation?.conflicts.role || identityValidation?.conflicts.label);
  const unsavedIdentity = identityDirty || identityInvalid || identityConflict;
  const showSaveBar = !!existing && (unsavedIdentity || settingsDirty || savingExisting);
  const canSaveExisting = showSaveBar && !savingExisting && !archivingExistingMember && !identityInvalid && !identityConflict
    && (!identityDirty || !!onSaveExistingMember)
    && (!runtimeDirty || controls.modelEditable)
    && (!permissionDirty || controls.permissionEditable && controls.permissionModes?.some(mode => mode.id === runtimeEditor.permission));
  const existingName = existing ? existingNames.get(existing.id) ?? existing.name : '';
  const fullAccessWarning = !!(runtimeEditor.loaded && runtimeEditor.permission
    && requiresFullAccessConfirmation(runtimeEditor.loaded.read.session.permissionMode, runtimeEditor.permission));
  const roleError = identityValidation?.conflicts.role ? t('orca.teamView.existingEdit.identityConflict')
    : identityValidation?.reservedRole ? t('orca.createWorker.customRolePredefinedError')
      : identityValidation?.invalidRole ? t('orca.teamView.existingEdit.customRoleRequired') : undefined;
  const labelError = identityValidation?.conflicts.label ? t('orca.teamView.existingEdit.identityConflict')
    : identityValidation?.invalidLabel ? t('orca.editWorker.labelInvalid') : undefined;
  const discardIdentity = () => {
    setIdentityFields(null);
    setIdentityError(undefined);
    setIdentitySaved(false);
    setPartiallySaved(false);
  };
  useLayoutEffect(() => {
    setSelectedExistingId(null);
    setLeaveExisting(null);
    discardIdentity();
    setIdentitySaving(false);
    return () => { identityRequest.current = null; };
  }, [open, existingTeamId, deviceScope]);
  useLayoutEffect(() => {
    setLeaveExisting(null);
    discardIdentity();
    setIdentitySaving(false);
    return () => {
      identityRequest.current = null;
      if (savedTimer.current !== null) clearTimeout(savedTimer.current);
    };
  }, [runtimeEditor.scope]);
  useLayoutEffect(() => {
    if (selectedExistingId && !existing) setSelectedExistingId(null);
  }, [existing, selectedExistingId]);
  useEffect(() => {
    if (unsavedIdentity || settingsDirty) setIdentitySaved(false);
  }, [unsavedIdentity, settingsDirty]);
  useEffect(() => {
    if (!showSaveBar) setPartiallySaved(false);
  }, [showSaveBar]);
  const saveExisting = async (): Promise<boolean> => {
    if (!existing || identityRequest.current || runtimeEditor.pending()) return false;
    if (!canSaveExisting) {
      const fields = progressRef.current;
      const target = identityInvalid || identityConflict ? '[data-existing-identity] [aria-invalid="true"]'
        : runtimeDirty && !controls.modelEditable ? '[data-existing-runtime] [tabindex="-1"]'
          : '[data-existing-permission] [tabindex="-1"]';
      fields?.querySelector<HTMLElement>(target)?.focus();
      return false;
    }
    const group = existingMemberRuntime?.beginSave?.(existing.id);
    if (existingMemberRuntime?.beginSave && !group) return false;
    const request = {};
    const owner = getDataOwnerGeneration();
    const current = () => identityRequest.current === request && isDataOwnerGenerationCurrent(owner)
      && group?.current() !== false;
    identityRequest.current = request;
    setIdentitySaving(true);
    setIdentityError(undefined);
    let wroteIdentity = false;
    try {
      const sections = { runtime: runtimeDirty, permission: permissionDirty };
      const validation = settingsDirty ? await runtimeEditor.validateSections(sections, current) : 'ready';
      if (!current() || validation === 'stale') return false;
      if (validation !== 'ready') {
        progressRef.current?.querySelector<HTMLElement>(`[data-existing-${validation}]`)?.focus();
        return false;
      }
      if (identityDirty && identityDraft && identityValidation && onSaveExistingMember) {
        const result = await onSaveExistingMember(existing.id, identityValidation.patch, {
          baseline: identityDraft.baseline, save: group,
        });
        if (!current() || result === undefined) return false;
        if (result !== true) {
          setIdentityError(result);
          return false;
        }
        setIdentityFields(null);
        wroteIdentity = true;
      }
      if (settingsDirty) {
        const result = await runtimeEditor.saveSections(sections, group);
        if (!current() || result.runtime === 'stale' || result.permission === 'stale') return false;
        if (!result.ok) {
          if (wroteIdentity || result.runtime === 'effective' || result.runtime === 'deferred') setPartiallySaved(true);
          return false;
        }
      }
      setPartiallySaved(false);
      setIdentitySaved(true);
      if (savedTimer.current !== null) clearTimeout(savedTimer.current);
      savedTimer.current = setTimeout(() => setIdentitySaved(false), 3000);
      return true;
    } catch {
      if (current()) {
        setIdentityError(t('orca.editWorker.saveFailed'));
        if (wroteIdentity) setPartiallySaved(true);
      }
      return false;
    } finally {
      group?.release();
      if (identityRequest.current === request) {
        identityRequest.current = null;
        setIdentitySaving(false);
      }
    }
  };
  const discardExisting = () => {
    discardIdentity();
    runtimeEditor.discard();
  };
  const saveBarActions = showSaveBar ? <>
    <Button type="button" size="sm" variant="secondary" tone="quiet" disabled={savingExisting || archivingExistingMember}
      onClick={discardExisting}>{t('orca.teamView.existingEdit.discard')}</Button>
    <Button type="button" size="sm" variant="cta" palette="confirmation" loading={savingExisting}
      disabled={!canSaveExisting}
      className="min-w-max [&[aria-busy=true]>span:first-child]:opacity-100 [&[aria-busy=true]>span[aria-hidden=true]]:hidden"
      onClick={() => void saveExisting()}>
      <span className="grid">
        <span className="invisible col-start-1 row-start-1" aria-hidden>{t('orca.teamView.existingEdit.saving')}</span>
        <span className="invisible col-start-1 row-start-1" aria-hidden>{t('orca.teamView.existingEdit.saveChanges')}</span>
        <span className="col-start-1 row-start-1">{t(savingExisting ? 'orca.teamView.existingEdit.saving' : 'orca.teamView.existingEdit.saveChanges')}</span>
      </span>
    </Button>
  </> : null;
  const saveSummary = partiallySaved && showSaveBar
    ? <p role="status" className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.existingEdit.remainingChanges')}</p>
    : null;
  const discardExistingAndLeave = () => {
    setLeaveExisting(null);
    discardExisting();
    leaveExisting?.();
  };

  const requestLeaveExisting = (action: () => void) => {
    if (identityRequest.current || runtimeEditor.pending() || archivingExistingMember) return;
    if (unsavedIdentity || settingsDirty) setLeaveExisting(() => action);
    else action();
  };
  const selectedMemberId = selected?.member.id ?? existing?.id;
  useEffect(() => {
    if (!editorScrollRequest) return;
    if (!open || showingProgress || editorScrollRequest.memberId !== selectedMemberId) {
      setEditorScrollRequest(null);
      return;
    }
    if (addDeviceId !== undefined) return;
    let frame = requestAnimationFrame(function revealEditor() {
      if (dialogContent?.querySelector('[data-team-add-popover]')) {
        frame = requestAnimationFrame(revealEditor);
        return;
      }
      setEditorScrollRequest(null);
      const scrollArea = teamScrollRef.current;
      const heading = editorHeadingRef.current;
      const firstSettings = progressRef.current?.querySelector(existing ? '[data-existing-runtime]' : 'textarea');
      if (window.innerWidth >= 720 || !scrollArea || !heading) return;
      const viewport = scrollArea.getBoundingClientRect();
      const headingBounds = heading.getBoundingClientRect();
      const editorBottom = firstSettings?.getBoundingClientRect().bottom ?? headingBounds.bottom;
      if (headingBounds.top >= viewport.top && editorBottom <= viewport.top + scrollArea.clientHeight) return;
      scrollArea.scrollTo({
        top: scrollArea.scrollTop + headingBounds.top - viewport.top - 16,
        behavior: reducedMotion ? 'instant' : 'smooth',
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [addDeviceId, dialogContent, editorScrollRequest, open, reducedMotion, selectedMemberId, showingProgress, existing]);

  const returnToCanvas = (id: string) => {
    const scrollArea = teamScrollRef.current;
    const card = Array.from(scrollArea?.querySelectorAll<HTMLButtonElement>('button[data-team-member-id]') ?? [])
      .find(element => element.dataset.teamMemberId === id);
    if (!scrollArea || !card) return;
    setEditorScrollRequest(null);
    card.focus({ preventScroll: true });
    const viewport = scrollArea.getBoundingClientRect();
    const bounds = card.getBoundingClientRect();
    const delta = bounds.top < viewport.top ? bounds.top - viewport.top
      : Math.max(0, bounds.bottom - viewport.top - scrollArea.clientHeight);
    if (delta) scrollArea.scrollTo({ top: scrollArea.scrollTop + delta, behavior: reducedMotion ? 'instant' : 'smooth' });
  };

  const count = draft.members.length;
  const memberCount = count + (existingMembers?.length ?? 0);
  const total = (limits?.activeCount ?? 0) + count;
  const full = limits !== null && total >= limits.hardLimit;
  const hardLimitWarning = full ? t('orca.teamView.hardLimit', { count: limits.hardLimit }) : undefined;
  const deviceBlockedReason = (device: WorkerTeamDevice | undefined) => !device?.online
    ? t('ccAgent.sidebar.deviceGroup.offline')
    : !device.supported ? t('orca.createWorker.deviceNeedsUpdate') : undefined;
  const softLimit = limits?.softLimit;
  const aboveSoftLimit = softLimit !== undefined && total > softLimit;
  const invalidMember = cards.some((card) => !card.valid);
  const templateModified = templateSelection !== null && templateSelection !== 'blank'
    && (draft.pinnedDevices.length > 0 || templateSelection.signature !== workerTeamDraftSignature(draft.members));
  const favoriteWarning = favorites.failure
    ? t(favorites.failure === 'limit' ? 'orca.teamView.favorites.limit'
      : favorites.failure === 'invalid-input' ? 'orca.teamView.favorites.invalid'
        : favorites.failure === 'conflict' ? 'orca.teamView.favorites.conflict' : 'orca.teamView.favorites.writeFailed')
    : undefined;
  const activeMembersAtLimit = limits !== null && limits.activeCount >= limits.hardLimit;
  const available = limits === null ? 0 : Math.max(0, limits.hardLimit - limits.activeCount);
  const draftExceedsLimit = limits !== null && !activeMembersAtLimit && count > available;
  const reachesLimit = full && count > 0 && total === limits.hardLimit;
  const capacityMessage = activeMembersAtLimit ? t('orca.teamView.hardLimitWithResolution', {
    active: limits.activeCount,
    limit: limits.hardLimit,
  }) : draftExceedsLimit ? t('orca.teamView.overHardLimit', { limit: limits.hardLimit, available, excess: count - available })
    : reachesLimit ? t('orca.teamView.reachesHardLimit', { count: limits.hardLimit })
      : undefined;
  const cancelEmpty = count === 0 ? onCancelEmpty : undefined;
  const canFinish = Boolean(existingMembers && count === 0 && !cancelEmpty && !submitLabel);
  const dirtyMemberHint = count > 0 && (unsavedIdentity || settingsDirty || savingExisting)
    ? t('orca.teamView.existingEdit.finishBeforeAdding', { name: existingName })
    : undefined;
  const capacityWarning = activeMembersAtLimit || draftExceedsLimit ? capacityMessage : undefined;
  const preparationWarning = favoriteWarning ?? (!limits ? t('orca.teamView.limitsUnavailable')
    : invalidMember && !loadingDevices ? cards.find(card => card.validationWarning)?.validationWarning ?? t('orca.teamView.invalidMember') : undefined);
  const softLimitWarning = !reachesLimit && aboveSoftLimit ? t('orca.rolePill.softLimitHint', { count: softLimit }) : undefined;
  const footerWarning = dirtyMemberHint ?? capacityWarning ?? preparationWarning ?? softLimitWarning
    ?? (favorites.readFailure ? t('orca.teamView.favorites.unavailable') + (import.meta.env.DEV ? ` (${favorites.readFailure})` : '') : undefined);
  const showsLimitHint = !dirtyMemberHint && (capacityWarning || (!preparationWarning && softLimitWarning) || (!footerWarning && reachesLimit));
  const assignmentHint = draft.members.some(({ values }) => values.initialTask.trim())
    ? t('orca.teamView.unassignedByLead') : t('orca.teamView.leadAssignsWork');
  const footerHint = reachesLimit ? capacityMessage : submitHint;
  const waitForLead = !canFinish && !footerHint && !footerWarning;
  const canSubmit = !unsavedIdentity && !settingsDirty && !savingExisting && !archivingExistingMember && limits !== null && count > 0 && total <= limits.hardLimit && !invalidMember && !cards.some(card => card.error);
  const blockedDeviceId = draft.members.find(({ values: { executionDeviceId } }) => {
    if (executionDeviceId === null) return false;
    const device = deviceById.get(executionDeviceId);
    return !device?.online || !device.supported;
  })?.values.executionDeviceId;
  const blockedDevice = blockedDeviceId ? deviceById.get(blockedDeviceId) : undefined;
  const submitBlockedReason = canSubmit ? undefined
    : dirtyMemberHint ?? (activeMembersAtLimit || draftExceedsLimit ? hardLimitWarning
      : blockedDeviceId && !loadingDevices ? t(blockedDevice?.online ? 'orca.teamView.submitDeviceNeedsUpdate' : 'orca.teamView.submitDeviceOffline', {
        name: blockedDevice?.name || t('orca.rolePill.unknownDevice'),
      }) : undefined);
  const submitText = submitLabel ?? (existingMembers ? t('orca.teamView.appendMembers', { count })
    : count > 0 ? t('orca.teamView.start', { count }) : t('orca.createWorker.enableCollabSubmit'));
  const latestView = useRef({ draft, cards, limits, canSubmit, open, onSubmit, validateMember, favorites, draftMemoryScope });
  latestView.current = { draft, cards, limits, canSubmit, open, onSubmit, validateMember, favorites, draftMemoryScope };
  const canAdd = fitsTeamSize(limits, count + 1);
  const addCapacityBlockedReason = canAdd ? undefined : capacityMessage ?? t('orca.teamView.limitsUnavailable');
  const showAppendEmptyState = count === 0 && (existingMembers?.length ?? 0) > 0;
  const limitsReady = limits !== null;
  const favoritesChecking = favorites.enabled && favorites.checkingAvailability;
  useEffect(() => {
    if (!open || !autoAddPending) return;
    if (showingProgress || count > 0 || (limitsReady && !canAdd)) {
      setAutoAddPending(false);
      return;
    }
    if (!limitsReady || !devicesReady || favoritesChecking || !dialogContent) return;

    const showAddMember = () => {
      setAutoAddPending(false);
      setAddDeviceId(null);
    };
    const animations = reducedMotion ? [] : dialogContent.getAnimations?.().filter(
      (animation) => animation.pending || animation.playState === 'running',
    ) ?? [];
    if (!animations.length) {
      showAddMember();
      return;
    }
    let canceled = false;
    void Promise.allSettled(animations.map((animation) => animation.finished)).then(() => {
      if (!canceled) showAddMember();
    });
    return () => { canceled = true; };
  }, [open, autoAddPending, showingProgress, count, limitsReady, canAdd, devicesReady, favoritesChecking, dialogContent, reducedMotion]);
  const selectedCompanionKeys = new Set(draft.members.map(({ values }) => values.selectedBotKey));
  const companionsForDevice = (deviceId: string | null, currentKey?: string | null) => {
    if (deviceId !== null && deviceById.get(deviceId)?.online !== true) return [];
    return companions.filter((companion) => companion.deviceId === deviceId
      && (companion.key === currentKey || !selectedCompanionKeys.has(companion.key)));
  };

  const currentComputer = lead.computer?.isCurrent === true
    ? deviceDirectory?.find(device => device.isSelf)
      ?? deviceDirectory?.find(device => device.deviceId === authDeviceId)
    : undefined;
  const currentComputerName = currentComputer && (currentComputer.name.trim() || currentComputer.selfName?.trim())
    ? selfDeviceName(currentComputer) : undefined;
  const localName = currentComputerName || lead.computer?.name || localLabel;
  const localPlatform = currentComputer?.platform ?? lead.computer?.platform ?? null;
  const localDescription = lead.computer?.isCurrent === false
    ? t('orca.createWorker.leadComputer')
    : t('orca.teamView.localComputerDescription');
  const leadSubtitle = [lead.modelLabel, leadLocation].filter(Boolean).join(' · ');
  const usedDeviceIds = new Set(draft.members.map(({ values }) => values.executionDeviceId));
  const existingDeviceIds = existingMembers?.map(({ executionDeviceId }) => executionDeviceId) ?? [];
  const visibleIds = new Set([...usedDeviceIds, ...draft.pinnedDevices, ...existingDeviceIds]);
  const availableDevices = displayedDevices.filter(({ online, supported }) => online && supported);
  const singleDevice = (devicesReady || (loadingDevices && previousDevices !== undefined)) && lead.computer?.isCurrent !== false
    && draft.pinnedDevices.length === 0
    && availableDevices.length === 0
    && !draft.members.some(({ values }) => values.executionDeviceId !== null)
    && !existingDeviceIds.some((deviceId) => deviceId !== null);
  const displayedDeviceById = new Map(displayedDevices.map((device) => [device.deviceId, device]));
  const addDevice = addDeviceId == null ? undefined : displayedDeviceById.get(addDeviceId);
  const canKeepAddOpen = canAdd && (addDeviceId === null || (
    addDeviceId !== undefined && visibleIds.has(addDeviceId) && addDevice?.online === true && addDevice.supported
  ));
  useEffect(() => {
    if (addDeviceId !== undefined && !canKeepAddOpen) setAddDeviceId(undefined);
  }, [addDeviceId, canKeepAddOpen]);
  const unavailableDevices: WorkerTeamDevice[] = [...visibleIds]
    .filter((deviceId): deviceId is string => deviceId !== null && !displayedDeviceById.has(deviceId))
    .map((deviceId) => ({
      deviceId, name: t('orca.rolePill.unknownDevice'), platform: null, supported: false, online: false,
    }));
  const visibleDevices = [...displayedDevices.filter(({ deviceId }) => visibleIds.has(deviceId)), ...unavailableDevices];
  const remainingDevices = availableDevices.filter(({ deviceId }) => !visibleIds.has(deviceId));
  const layoutKey = draftMemoryScope && JSON.stringify([draftMemoryScope.key, existingMemberHostId]);
  useEffect(() => {
    if (!open || !layoutKey || !devicesReady || showingProgress) return;
    deviceCountBySession.delete(layoutKey);
    deviceCountBySession.set(layoutKey, availableDevices.length);
    if (deviceCountBySession.size > MAX_DEVICE_LAYOUTS) {
      const oldest = deviceCountBySession.keys().next().value;
      if (oldest !== undefined) deviceCountBySession.delete(oldest);
    }
  }, [open, layoutKey, devicesReady, showingProgress, availableDevices.length]);
  const previousCount = layoutKey ? deviceCountBySession.get(layoutKey) : undefined;
  const showDevicePicker = !showingProgress && (initialDeviceLoading
    ? previousCount === undefined || previousCount > visibleDevices.length
    : remainingDevices.length > 0);
  const computerCount = visibleDevices.length + 1;
  const loadingBlocksAdd = open && loadingDevices && canAdd && (
    addDeviceId !== null || (!initialDeviceLoading && (
      visibleDevices.some(device => device.online && device.supported) || remainingDevices.length > 0
    ))
  );
  const [showLoadingHint, setShowLoadingHint] = useState(false);
  useEffect(() => {
    if (!loadingBlocksAdd) {
      setShowLoadingHint(false);
      return;
    }
    const timer = setTimeout(() => setShowLoadingHint(true), 300);
    return () => clearTimeout(timer);
  }, [loadingBlocksAdd]);
  const showFooterLoading = loadingBlocksAdd && showLoadingHint && !footerWarning && !reachesLimit
    && !cards.some(card => card.error);
  const loadingHint = t('bots.cloud.loadingDevices');

  const afterVoiceSettles = async (
    action: (stopped?: StoppedTask) => void,
    actionScope?: Pick<typeof favorites, 'isCurrent' | 'isDraftCurrent'>,
    confirmed = false,
  ) => {
    if (!confirmed && (unsavedIdentity || settingsDirty || identityRequest.current || runtimeEditor.pending() || archivingExistingMember)) {
      requestLeaveExisting(() => void afterVoiceSettles(action, actionScope, true));
      return;
    }
    if (settlingVoiceRef.current || actionScope?.isCurrent() === false) return;
    const voice = voiceRef.current;
    if (!selectedId || !voice || !voiceIsBusy(voice)) {
      action();
      return;
    }
    settlingVoiceRef.current = true;
    const isDraftCurrent = actionScope?.isDraftCurrent;
    settlingDraftScope.current = isDraftCurrent;
    setSettlingVoice(true);
    try {
      const initialTask = await voice.stop();
      if (initialTask === null || !latestView.current.open || voiceRef.current !== voice || voiceIsBusy(voice)
        || isDraftCurrent?.() === false) return;
      const stopped = { id: selectedId, initialTask };
      onDraftChange((current) => isDraftCurrent?.() === false ? current : ({
        ...current, members: updateStoppedTask(current.members, stopped),
      }));
      if (actionScope?.isCurrent() !== false) action(stopped);
    } finally {
      settlingVoiceRef.current = false;
      settlingDraftScope.current = undefined;
      setSettlingVoice(false);
    }
  };

  const requestMemberEditor = (id: string | null, narrow: boolean) => {
    setSelectedExistingId(null);
    discardIdentity();
    setSelectedId(id);
    setEditorScrollRequest(id && narrow ? { memberId: id } : null);
  };
  const selectMember = (id: string | null) => {
    const narrow = window.innerWidth < 720;
    if (!existing && id === selectedId) requestMemberEditor(id, narrow);
    else void afterVoiceSettles(() => requestMemberEditor(id, narrow));
  };

  const selectExistingMember = (id: string) => {
    const narrow = window.innerWidth < 720;
    const select = () => {
      if (existing?.id !== id) discardIdentity();
      setSelectedId(null);
      setSelectedExistingId(id);
      setEditorScrollRequest(narrow ? { memberId: id } : null);
    };
    if (existing?.id === id) select();
    else void afterVoiceSettles(select);
  };

  const close = () => {
    if (progress) {
      progress.onClose();
      return;
    }
    if (settlingVoiceRef.current) return;
    if (peerOrchestrationOpen && peerLinkCloseGuardRef.current) {
      peerLinkCloseGuardRef.current(() => {
        setPeerOrchestrationOpen(false);
        onClose();
      });
      return;
    }
    requestLeaveExisting(() => {
      if (voiceIsBusy(voiceRef.current)) void voiceRef.current?.cancel();
      onClose();
    });
  };

  const createMemberId = () => `${idPrefix}-${++nextId.current}`;
  const createMember = (seed: WorkerTeamMemberSeed): WorkerMemberDraft => ({
    id: createMemberId(),
    values: workerTeamMemberDraft(seed, restoreMember),
  });

  const addMember = (seed: WorkerTeamMemberSeed, customRole = false) => {
    const narrow = window.innerWidth < 720;
    void afterVoiceSettles(() => {
      const latest = latestView.current;
      if (!fitsTeamSize(latest.limits, latest.draft.members.length + 1)) return;
      const member = createMember(seed);
      requestMemberEditor(member.id, narrow);
      onDraftChange((current) => {
        if (!fitsTeamSize(latestView.current.limits, current.members.length + 1)) return current;
        const botKey = member.values.selectedBotKey;
        if (botKey && current.members.some(({ values }) => values.selectedBotKey === botKey)) return current;
        return {
          ...current,
          members: [...current.members, member],
          customRoles: customRole && seed.kind === 'worker'
            ? [...new Set([...current.customRoles, seed.role])] : current.customRoles,
        };
      });
    });
  };

  const updateMember = useCallback((id: string, update: SetStateAction<WorkerDraftValues>) => {
    const isCurrent = settlingDraftScope.current;
    onDraftChange((current) => {
      if (isCurrent?.() === false) return current;
      const target = current.members.find(member => member.id === id);
      if (!target) return current;
      const values = typeof update === 'function' ? update(target.values) : update;
      if (values.selectedBotKey && values.selectedBotKey !== target.values.selectedBotKey
        && current.members.some((member) => member.id !== id && member.values.selectedBotKey === values.selectedBotKey)) return current;
      return values === target.values ? current : {
        ...current, members: current.members.map(member => member.id === id ? { ...member, values } : member),
      };
    });
  }, [onDraftChange]);
  const updateSelectedMember = useCallback((update: SetStateAction<WorkerDraftValues>) => {
    if (selectedId === null || settlingDraftScope.current?.() === false) return;
    updateMember(selectedId, update);
  }, [selectedId, updateMember]);

  const replaceMemberRole = (id: string, role: string, customRole: boolean) => {
    const values = selected?.member.values;
    if (!values || (values.selectedRole ?? values.customRole) === role) return;
    void afterVoiceSettles(() => {
      onDraftChange((current) => ({
        ...current,
        members: current.members.map((member) => member.id === id
          ? { ...member, values: changeRole(member.values, role) } : member),
        customRoles: customRole ? [...new Set([...current.customRoles, role])] : current.customRoles,
      }));
    });
  };

  const removeMember = (id: string) => void afterVoiceSettles(() => {
    if (selectedId === id) setSelectedId(null);
    onDraftChange((current) => ({
      ...current, members: current.members.filter((member) => member.id !== id),
    }));
  });

  const clearTeamDraft = () => {
    const owner = draftMemoryScope?.owner ?? getDataOwnerGeneration();
    const isDraftCurrent = () => latestView.current.open
      && latestView.current.draftMemoryScope?.key === draftMemoryScope?.key
      && isDataOwnerGenerationCurrent(owner);
    void afterVoiceSettles((stopped) => {
      const latest = latestView.current;
      const cleared = updateStoppedTask(latest.draft.members, stopped);
      if (!replaceTeam([])) return;
      latest.favorites.parkUnsaved(cleared);
      latestView.current.favorites.clearSelection();
      setTemplateSelection('blank');
    }, { isCurrent: isDraftCurrent, isDraftCurrent });
  };

  const applyTemplate = (id: string) => {
    if (id === 'blank') {
      clearTeamDraft();
      return;
    }
    void afterVoiceSettles((stopped) => {
      const latest = latestView.current;
      if (id === 'restore-draft') {
        if (latest.favorites.canRestoreDraft && latest.favorites.isDraftCurrent()) {
          latest.favorites.restoreUnsaved(updateStoppedTask(latest.draft.members, stopped), replaceTeam);
        }
        return;
      }
      const template = WORKER_TEAM_TEMPLATES.find((item) => item.id === id);
      if (!template || !fitsTeamSize(latest.limits, template.roles.length)) return;
      const members = template.roles.map((role) => createMember({ kind: 'worker', role, executionDeviceId: null }));
      requestMemberEditor(null, false);
      setTemplateSelection({ id: template.id, signature: workerTeamDraftSignature(members) });
      latest.favorites.markTemplate(members, updateStoppedTask(latest.draft.members, stopped));
      onDraftChange((current) => ({ ...current, members, pinnedDevices: [] }));
    }, id === 'restore-draft' ? { isCurrent: favorites.isDraftCurrent, isDraftCurrent: favorites.isDraftCurrent } : undefined);
  };

  const replaceTeam = (members: readonly WorkerMemberDraft[]) => {
    const latest = latestView.current;
    if (!latest.open || voiceIsBusy(voiceRef.current) || (members.length > 0 && !fitsTeamSize(latest.limits, members.length))) return false;
    requestMemberEditor(null, false);
    setTemplateSelection(null);
    setFavoritesMenuOpen(false);
    onDraftChange((current) => ({
      ...current,
      members,
      pinnedDevices: [],
      customRoles: [...new Set([...current.customRoles, ...members.flatMap(({ values }) =>
        !values.selectedBotKey && values.selectedRole && !BUILTIN_WORKER_ROLES.includes(values.selectedRole) ? [values.selectedRole] : [])])],
    }));
    return true;
  };

  const saveFavorite = (mode: 'new' | 'update' = 'new') => void afterVoiceSettles((stopped) => {
    void latestView.current.favorites.save(updateStoppedTask(latestView.current.draft.members, stopped), mode);
  }, favorites);

  const requestFavoriteRemoval = (id: string, trigger: HTMLButtonElement) => {
    const favorite = favorites.entries.find((entry) => entry.id === id);
    if (!favorite || !favorites.isCurrent() || favorites.pending) return;
    favoriteRemovalTrigger.current = trigger;
    setFavoriteRemoval({ id, name: favorite.name, revision: favorite.revision, isCurrent: favorites.isCurrent });
  };
  const removal = favoriteRemoval?.isCurrent()
    && (confirmingFavoriteRemoval.current || favorites.entries.some(({ id }) => id === favoriteRemoval.id))
    ? favoriteRemoval : null;

  const confirmFavoriteRemoval = () => {
    if (!removal || confirmingFavoriteRemoval.current) return;
    const remove = () => {
      confirmingFavoriteRemoval.current = true;
      void latestView.current.favorites.remove(removal.id, removal.revision).finally(() => {
        confirmingFavoriteRemoval.current = false;
        setFavoriteRemoval((current) => current === removal ? null : current);
      });
    };
    if (favorites.matched?.id === removal.id) void afterVoiceSettles(remove, favorites);
    else remove();
  };
  const updateFavorite = !favorites.saved && favorites.modified ? favorites.matched : undefined;
  const favoriteSaveDisabled = favorites.pending || settlingVoice || (!favorites.saved && !favorites.canSave(draft.members));
  const capacityHint = (size: number) => limits && limits.activeCount + size > limits.hardLimit
    ? t('orca.teamView.applyHardLimit', { count: limits.hardLimit }) : undefined;

  const favoriteRows = <TeamFavoriteRows
    favorites={favorites}
    loadingDevices={loadingDevices}
    canApply={(size) => !showingProgress && fitsTeamSize(limits, size)}
    capacityHint={existingMembers && !showingProgress ? capacityHint : undefined}
    unavailable={(favorite) => {
      if (favorites.matched?.id === favorite.id) return cards.some((card) => !card.valid);
      const parked = favorites.parkedFavorite(favorite.id);
      const values = parked?.map((member) => member.values) ?? favorite.members.map(restoreWorkerTeamFavoriteMember);
      return values.some((member) => unavailableFavoriteMemberFields(member, devices, companions, { sshRemote: sshFavorites }).length > 0);
    }}
    onApply={(favorite) => void afterVoiceSettles((stopped) => {
      void favorites.apply(favorite, updateStoppedTask(latestView.current.draft.members, stopped), createMemberId, replaceTeam);
    }, favorites)}
    onRestore={(favorite) => void afterVoiceSettles((stopped) => {
      void favorites.apply(favorite, updateStoppedTask(latestView.current.draft.members, stopped), createMemberId, replaceTeam, true);
    }, favorites)}
    onRemove={requestFavoriteRemoval}
    onSaveCurrent={existingMembers ? undefined : saveFavorite}
    saveCurrentDisabled={showingProgress || !!favorites.matched || favorites.pending || settlingVoice || !favorites.canSave(draft.members)}
  />;
  const templateOptions = [
    ...(!existingMembers?.length || count > 0 ? [{
      value: 'blank', label: t(existingMembers?.length ? 'orca.teamView.existingEdit.clearPendingMembers' : 'orca.teamView.favorites.blank'),
      disabled: favorites.pending || savingExisting, title: undefined,
    }] : []),
    ...(favorites.canRestoreDraft && favorites.unsavedSize > 0 ? [{
      value: 'restore-draft', label: t('orca.teamView.favorites.restoreDraft'),
      disabled: favorites.pending || savingExisting || !fitsTeamSize(limits, favorites.unsavedSize),
      title: undefined,
    }] : []),
    ...WORKER_TEAM_TEMPLATES.map((template) => ({
      value: template.id, label: t(`orca.teamView.${template.id}`),
      disabled: favorites.pending || savingExisting || !fitsTeamSize(limits, template.roles.length),
      title: existingMembers && !showingProgress ? capacityHint(template.roles.length) : undefined,
    })),
  ];
  const selectedExecutionId = selected?.member.values.executionDeviceId;
  const selectedDevice = selectedExecutionId ? deviceById.get(selectedExecutionId) : undefined;
  const selectedDeviceName = selectedDevice?.name ?? (selectedExecutionId ? t('orca.rolePill.unknownDevice') : localName);
  const selectedDeviceStatus = selectedExecutionId
    ? t(selectedDevice?.online ? 'orca.createWorker.deviceOnline' : 'settings.remote.deviceUnavailable')
    : lead.computer?.isCurrent === false ? t('orca.createWorker.deviceOnline') : localLabel;
  const selectedDeviceSubtitle = !selectedExecutionId && lead.computer?.isCurrent !== false && localName === localLabel
    ? localDescription : `${selectedDeviceName} · ${selectedDeviceStatus}`;

  const renderMember = (card: TeamMemberCard) => {
    const { values, id } = card.member;
    const displayName = card.name || t('orca.teamView.chooseRole');
    const task = values.initialTask.trim();
    const kind = values.pluginEngine || values.modelGroup ? 'acp' : values.agent;
    const name = values.pluginEngine || !values.modelGroup ? card.engineName ?? engineName?.(id) : modelLabel(values, id);
    const followsCompanion = card.followsCompanionModel ??
      (!!values.selectedBotKey && !values.modelSelectionChosen && !values.modelGroup && !values.pluginEngine);
    const effort = values.modelGroup
      ? (progress ? progress.memberDisplay?.get(id)?.effort : values.routeTaskEffort)
      : values.pluginEngine ? values.pluginEngine.effort : values.effort;
    const model = followsCompanion
      ? t('orca.teamView.companionModel')
      : [
        progress?.memberDisplay?.get(id)?.model ?? formatWorkerModelName({
          modelId: values.pluginEngine?.modelId ?? selectedWorkerModelId(values.model, values.modelGroup),
          modelName: card.model,
          pluginModelName: values.pluginEngine?.modelId,
        }),
        effort && t(`effortLevels.${effort}`, { defaultValue: effort }),
      ].filter(Boolean).join(' · ');
    const directory = values.executionDeviceId
      ? values.remoteDirMode === 'path' && values.remoteDir
      : values.project.target && 'directory' in values.project.target && values.project.target.directory;
    const usesWorktree = !values.executionDeviceId && values.project.worktreeChecked;
    const branch = usesWorktree
      ? card.worktreeBranch ?? (progress ? values.project.sourceBranch.replace(/^refs\/(?:heads|remotes)\//, '') : undefined)
      : undefined;
    const usesTaskDirectory = values.executionDeviceId ? values.remoteDirMode === 'dialogue'
      : values.project.target && 'dialogue' in values.project.target;
    const project = (usesWorktree && card.projectName) || (directory && pathBasename(directory))
      || t(usesTaskDirectory ? 'newChat.folderPicker.dialogue' : 'orca.teamView.followLeadProject');
    const status = (progress?.memberStatus ?? memberStatus)?.get(id);
    const isSelected = !progress && selectedId === id;
    const pendingAddition = Boolean(existingMembers && !progress);
    const canRemove = !progress && (draftMemoryScope || count > 1 || card.favoriteIssues.length > 0);
    const { permission } = card;
    const warning = !progress ? card.error ?? card.warning : undefined;
    const hasTitleDetails = Boolean(permission || status || warning);
    const engineDescription = followsCompanion ? undefined : orcaTeamEngineName(kind, t('newChat.pluginEngines.genericName'), name);
    const sourceAgent = values.pluginEngine || (values.modelGroup && !isExpandedModelGroupId(values.modelGroup)) ? 'acp' : values.agent;
    const sourceDeviceId = values.pluginEngine ? values.pluginEngine.deviceId : values.agentDeviceId;
    const sourceDevice = values.executionDeviceId ? deviceById.get(values.executionDeviceId) : undefined;
    const sourceReadable = !sshFavorites && (!values.executionDeviceId || !!(sourceDevice?.online && sourceDevice.supported));

    return (
      <div key={id} className="group/member relative flex min-w-0 flex-col">
        <button
          type="button"
          data-team-action
          data-team-member-id={id}
          aria-pressed={progress ? undefined : isSelected}
          aria-label={displayName}
          aria-description={permission ? undefined : engineDescription}
          aria-describedby={[
            status && `${id}-status`,
            pendingAddition && `${id}-pending`,
            !progress && (card.warning || card.error) && `${id}-error`,
            permission && `${id}-permission`,
            task && `${id}-task`,
          ].filter(Boolean).join(' ') || undefined}
          disabled={showingProgress}
          className={cn(
            'grid w-full min-w-0 grow content-start gap-1 rounded-xl border bg-[var(--surface-elevated)] px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            isSelected
              ? 'border-[var(--focus-ring)]'
              : 'border-[var(--border-default)] enabled:hover:bg-[var(--surface-hover)]',
            pendingAddition ? 'border-dashed' : isSelected && 'ring-1 ring-[var(--focus-ring)]',
          )}
          title={task || undefined}
          onClick={() => selectMember(id)}
        >
          <span className="flex min-w-0 items-start gap-1.5 text-13 font-medium leading-[1.54]">
            <span className="inline-flex h-5 shrink-0 items-center"><TeamMemberAvatar bot={card.avatar ?? card.companion?.bot} /></span>
            <span className="flow-root min-w-0 flex-1">
              {(hasTitleDetails || canRemove || pendingAddition) && <span className={cn(
                'float-end flex h-5 max-w-[65%] items-center gap-1.5', hasTitleDetails && 'ms-1.5', canRemove && 'pr-4',
              )}>
                {pendingAddition && <span id={`${id}-pending`} className="min-w-0 truncate rounded bg-[var(--surface-chip)] px-1.5 text-11 font-normal text-[var(--text-secondary)]">
                  {t('orca.teamView.existingEdit.pending')}
                </span>}
                {permission && <MemberPermissionIcon {...permission} descriptionId={`${id}-permission`} engineDescription={engineDescription} />}
                {status && <span id={`${id}-status`} className="min-w-0 truncate text-11 leading-[1.818]">{status}</span>}
                {warning && <Tip text={warning} side="top" align="end" contentClassName="max-w-64 whitespace-normal">
                  <span className="inline-flex shrink-0" aria-hidden>
                    <TriangleAlert size={13} className="text-[var(--warning-fg)]" />
                  </span>
                </Tip>}
              </span>}
              <span title={displayName} className="break-keep [overflow-wrap:anywhere]">{displayName}</span>
            </span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            {followsCompanion ? <Bot size={13} className="shrink-0" aria-hidden /> : (
              <WorkerModelSourceMark label={engineDescription} agent={sourceAgent}
                providerId={values.pluginEngine?.providerId ?? (sourceAgent === 'acp' ? null : values.providerSource)}
                modelId={values.pluginEngine?.modelId ?? values.model} agentDeviceId={sourceDeviceId}
                taskDeviceId={values.executionDeviceId ?? existingMemberHostId} routed={!!values.modelGroup}
                readRemote={sourceReadable}
                remote={!!sourceDeviceId || !!values.executionDeviceId} />
            )}
            <span title={model} className="truncate">{model}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            {branch ? <GitBranch size={13} className="shrink-0" aria-hidden /> : <Folder size={13} className="shrink-0" aria-hidden />}
            <span title={directory || project} className={cn('min-w-0 truncate', branch && 'max-w-[65%]')}>{project}</span>
            {branch && <span title={branch} className="min-w-0 truncate font-mono">· {branch}</span>}
          </span>
          {task && (
            <span id={`${id}-task`} className="flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
              <MessageSquareText size={13} className="shrink-0" aria-hidden />
              <span className="sr-only">{t('orca.createWorker.initialTaskLabel')}: </span>
              <span className="truncate">{task}</span>
            </span>
          )}
        </button>
        {!progress && card.notice && <p role="status" className="mt-1 break-words text-12 text-[var(--warning-fg)]">{card.notice}</p>}
        {!progress && (card.error ? <p id={`${id}-error`} role="status" className="mt-1 break-words text-12 text-[var(--warning-fg)]">{card.error}</p>
          : card.warning && <span id={`${id}-error`} className="sr-only">{card.warning}</span>)}
        {canRemove && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            tone="quiet"
            className="pointer-events-none absolute right-1 top-2 size-6 px-0 opacity-0 group-hover/member:pointer-events-auto group-hover/member:opacity-100 group-focus-within/member:pointer-events-auto group-focus-within/member:opacity-100"
            data-team-action
            aria-label={t('orca.teamView.removeMember', { name: card.name })}
            onClick={() => removeMember(card.member.id)}
          >
            <X size={13} aria-hidden />
          </Button>
        )}
      </div>
    );
  };

  const renderExistingMember = (member: WorkerTeamExistingMember) => {
    const name = (progress?.existingNames ?? existingNames).get(member.id) ?? member.name;
    return (
      <ExistingTeamMemberCard key={member.id} member={member} name={name}
        selected={existing?.id === member.id} showingProgress={showingProgress}
        saving={savingExisting} archiving={archivingExistingMember}
        archiveLabel={onArchiveExistingMember && !showingProgress ? t('orca.rolePill.archiveWorkerAria', { name }) : undefined}
        liveLeadSessionId={showingProgress ? undefined : existingLeadSessionId} hostId={existingMemberHostId}
        onSelect={selectExistingMember}
        onArchive={() => requestLeaveExisting(() => onArchiveExistingMember?.(member.id))} />
    );
  };

  const setAddMemberOpen = (deviceId: string | null, next: boolean) => {
    const toggle = () => {
      setAutoAddPending(false);
      setAddDeviceId((current) => next ? deviceId : current === deviceId ? undefined : current);
    };
    if (next) requestLeaveExisting(toggle);
    else toggle();
  };

  const renderDevice = (device: WorkerTeamDevice | null) => {
    const deviceId = device?.deviceId ?? null;
    const name = device?.name ?? localName;
    const existingResidents = existingMembers?.filter((member) => member.executionDeviceId === deviceId) ?? [];
    const residents = cards.filter(({ member }) => member.values.executionDeviceId === deviceId);
    const residentCount = residents.length + existingResidents.length;
    if (initialDeviceLoading && device) return <DevicePlaceholder key={deviceId} columns={memberColumns(residentCount)} />;
    const status = !device ? 'online' : !device.online ? 'offline' : device.supported ? 'online' : 'needsUpdate';
    const creating = creatingDevices?.has(deviceId);
    const subtitle = <DeviceStatus status={status} protocol={device?.protocol} creating={creating}
      description={device ? undefined : localDescription} />;
    const canAddHere = canAdd && (!device || (device.online && device.supported));
    const blockedReason = addCapacityBlockedReason ?? (loadingDevices && addDeviceId !== deviceId
      ? t('bots.cloud.loadingDevices') : device ? deviceBlockedReason(device) : undefined);
    const add = !progress && <TeamAddMember
      name={name}
      portalContainer={dialogContent}
      description={device ? <DeviceStatus status={status} /> : subtitle}
      label={device && !residents.length ? t('orca.teamView.addToComputer', { name }) : t('orca.teamView.addMember')}
      refreshing={deviceId !== null && loadingDevices}
      open={canAddHere && addDeviceId === deviceId}
      onOpenChange={(next) => setAddMemberOpen(deviceId, next)}
      triggerRef={deviceId === null ? localAddTriggerRef : undefined}
      blockedReason={blockedReason}
      roles={roleChoices}
      companions={companionsForDevice(deviceId)}
      removeRole={removeRole}
      roleLabel={roleLabel}
      onAddRole={(role, customRole) => addMember({ kind: 'worker', role, executionDeviceId: deviceId }, customRole)}
      onAddCompanion={(companion) => addMember({ kind: 'companion', companion })}
    />;
    return (
      <section
        key={deviceId === null ? 'local' : `remote:${deviceId}`}
        aria-label={name}
        data-creating={creating || undefined}
        data-testid={device ? undefined : 'worker-team-local-device'}
        style={{ '--member-count': residentCount, '--requested-columns': memberColumns(residentCount) } as CSSProperties}
        className="worker-team-device flex min-w-0 flex-col gap-2 rounded-xl border border-[var(--border-default)] p-3"
      >
        <div className="flex min-w-0 items-center gap-2.5 pb-1">
          <span className="worker-team-device-glyph grid size-8 shrink-0 place-items-center rounded-lg border border-transparent bg-[var(--surface-chip)]">
            <PlatformGlyph platform={device ? device.platform ?? null : localPlatform} isMobile={false} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 title={name} className="truncate text-13 font-semibold">{name}</h3>
            {subtitle}
          </div>
          {!progress && residentCount === 0 && device && (
            <Button
              size="sm"
              variant="secondary"
              tone="quiet"
              className="w-7 shrink-0 px-0"
              aria-label={t('orca.teamView.removeComputer', { name })}
              data-team-action
              onClick={() => onDraftChange((current) => ({
                ...current, pinnedDevices: current.pinnedDevices.filter((id) => id !== deviceId),
              }))}
            >
              <X size={13} aria-hidden />
            </Button>
          )}
        </div>
        {residentCount > 0 ? (
          <div className="worker-team-device-members">
            {existingResidents.map(renderExistingMember)}
            {residents.map(renderMember)}
          </div>
        ) : (
          <p className="grid min-h-12 place-items-center text-12 text-[var(--text-secondary)]">{t('orca.teamView.emptyTeam')}</p>
        )}
        {add && <div className="worker-team-device-add">{add}</div>}
      </section>
    );
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal flex items-center justify-center" style={WINDOW_NO_DRAG_STYLE}>
          <Dialog.Content
            ref={setDialogContent}
            className="modal-panel worker-collab-panel relative z-raised flex h-[min(1000px,calc(100dvh-32px))] w-[calc(100vw-32px)] max-w-[1360px] flex-col overflow-hidden outline-none"
            aria-describedby={undefined}
            onOpenAutoFocus={(event) => {
              openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
              if (progress) {
                event.preventDefault();
                progressRef.current?.focus({ preventScroll: true });
              } else if (autoOpenAddMember && count === 0) {
                if (canAdd) event.preventDefault();
                setAutoAddPending(true);
              }
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true });
            }}
            onEscapeKeyDown={(event) => {
              if (settlingVoiceRef.current || voiceIsBusy(voiceRef.current) || isComposing(event)) {
                event.preventDefault();
              } else if (progress) {
                event.preventDefault();
                progress.onEscape();
              } else if (peerOrchestrationOpen && peerLinkEscapeRef.current?.()) {
                event.preventDefault();
              }
            }}
            onPointerDownOutside={(event) => event.preventDefault()}
            style={WINDOW_NO_DRAG_STYLE}
          >
            {keepPeerOrchestrationMounted && existingTeamId && existingLeadSessionId ? (
              <>
                <Dialog.Title className="sr-only">{t('orca.peerLink.title')}</Dialog.Title>
                <OrcaPeerLinkOrchestrator
                  teamId={existingTeamId}
                  leadSessionId={existingLeadSessionId}
                  leadName={leadName}
                  leadModelLabel={lead.modelLabel}
                  leadDeviceName={leadLocation}
                  members={buildPeerLinkMembers({
                    existingMembers: existingMembers ?? [],
                    existingNames,
                    devices: visibleDevices,
                    localDeviceName: localName,
                    localPlatform,
                    unknownDeviceName: t('orca.rolePill.unknownDevice'),
                  })}
                  localDeviceName={localName}
                  localPlatform={localPlatform}
                  onReturnToTeam={() => {
                    openedPeerTeamIdentityRef.current = null;
                    setPeerOrchestrationOpen(false);
                    requestAnimationFrame(() => {
                      if (teamScrollRef.current) {
                        teamScrollRef.current.scrollTop = savedTeamScrollTopRef.current;
                      }
                    });
                  }}
                  onCloseDialog={() => {
                    openedPeerTeamIdentityRef.current = null;
                    setPeerOrchestrationOpen(false);
                    onClose();
                  }}
                  onEscapeInterceptorChange={(handler) => {
                    peerLinkEscapeRef.current = handler;
                  }}
                  onCloseGuardChange={(handler) => {
                    peerLinkCloseGuardRef.current = handler;
                  }}
                />
              </>
            ) : <>
            <header className="flex h-[68px] shrink-0 min-w-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3">
              <div className="min-w-0 flex-1">
                <Dialog.Title className="truncate text-16 font-semibold">{title ?? t('orca.createWorker.enableCollabTitle')}</Dialog.Title>
                {existingMembers ? (
                  <AppendTeamSubtitle lead={leadName}
                    existing={t('orca.teamView.existingCount', { count: existingMembers.length })}
                    pending={progress?.headingStatus ?? (count > 0 ? t('orca.teamView.appendCount', { count }) : undefined)} />
                ) : (
                  <p className="truncate text-12 text-[var(--text-secondary)]">
                    {memberCount > 0
                      ? `${t('orca.teamView.memberCount', { count: memberCount })} · ${t('orca.teamView.computerCount', { count: computerCount })}`
                      : t('orca.teamView.emptyTeam')}
                  </p>
                )}
              </div>
              {headerControls && (
                <div className="ml-auto flex shrink-0 items-center">
                  {headerControls(action => void afterVoiceSettles(() => action()))}
                </div>
              )}
              <Button
                size="sm"
                variant="secondary"
                tone="quiet"
                className="w-7 px-0"
                aria-label={t('orca.teamView.close')}
                onClick={close}
              >
                <X size={16} aria-hidden />
              </Button>
            </header>
            <div className={cn('grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] min-[1080px]:grid-cols-[208px_minmax(0,1fr)] min-[1080px]:grid-rows-[minmax(0,1fr)]',
              progress ? 'grid-rows-[minmax(0,1fr)]' : 'grid-rows-[auto_minmax(0,1fr)]')}>
              <nav inert={showingProgress} aria-label={t(favorites.enabled ? 'orca.teamView.favorites.navigation' : 'orca.teamView.templates')} className="hidden min-h-0 min-w-0 overflow-y-auto border-r border-[var(--border-default)] p-3 min-[1080px]:block">
                {favorites.enabled && favoriteRows}
                <h2 className="mb-2 mt-4 px-1 text-12 font-medium text-[var(--text-secondary)]">{t('orca.teamView.templates')}</h2>
                <div className="grid gap-1">
                  {templateOptions.map((template) => {
                    const button = (
                      <button
                        key={template.value}
                        type="button"
                        aria-label={template.label}
                        aria-pressed={template.value === templateId}
                        aria-description={template.value === templateId && templateModified ? t('orca.teamView.modifiedTemplate') : undefined}
                        disabled={showingProgress || template.disabled}
                        className={cn(
                          'flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left text-13 outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]',
                          template.title && 'pointer-events-none',
                          template.value === templateId ? 'bg-[var(--surface-chip)] font-medium' : 'hover:bg-[var(--surface-hover)]',
                        )}
                        onClick={() => applyTemplate(template.value)}
                      >
                        <Users size={14} className="shrink-0" aria-hidden />
                        <span className="min-w-0 flex-1 truncate" title={template.label}>{template.label}</span>
                        {template.value === templateId && templateModified && (
                          <span className="shrink-0 text-11 text-[var(--text-secondary)]">{t('orca.teamView.modifiedTemplate')}</span>
                        )}
                      </button>
                    );
                    return template.title ? (
                      <Tip key={template.value} text={template.title} side="right">
                        <span className="block" tabIndex={0}>{button}</span>
                      </Tip>
                    ) : button;
                  })}
                </div>
              </nav>
              {!progress && <div className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 border-b border-[var(--border-default)] px-4 py-2 min-[1080px]:hidden">
                <Select
                  label={t('orca.teamView.templates')}
                  placeholder={t('orca.teamView.templates')}
                  value={templateId ?? ''}
                  size="compact"
                  width="full"
                  options={templateOptions}
                  onValueChange={applyTemplate}
                />
                {favorites.enabled && (favorites.available ? <Popover open={favoritesMenuOpen} onOpenChange={setFavoritesMenuOpen}>
                  <PopoverTrigger asChild>
                    <Button size="sm" variant="secondary" tone="quiet">
                      {t('orca.teamView.favorites.title')}<ChevronDown size={14} aria-hidden />
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent align="end" collisionPadding={8} className={TEAM_POPOVER_CLASS} onEscapeKeyDown={preventCompositionEscape}>
                    {favoriteRows}
                  </PopoverContent>
                </Popover> : <p className="text-12 text-[var(--text-secondary)]">{
                  favorites.checkingAvailability ? t('ccAgent.common.loading') : t('orca.teamView.favorites.unavailable')
                }</p>)}
              </div>}
              <div ref={teamScrollRef} className="grid min-h-0 min-w-0 grid-cols-1 grid-rows-[max-content_max-content] overflow-y-auto min-[720px]:grid-cols-[minmax(0,1fr)_minmax(265px,304px)] min-[720px]:grid-rows-[minmax(0,1fr)] min-[720px]:overflow-hidden min-[1080px]:grid-cols-[minmax(0,1fr)_300px]">
                <div
                  data-testid="worker-team-canvas"
                  className="worker-team-canvas min-h-[280px] min-w-0 p-[var(--canvas-inset,1rem)] min-[720px]:overflow-y-auto min-[720px]:[--canvas-inset:1rem] min-[1080px]:[--canvas-inset:1.25rem]"
                  onClick={(event) => {
                    if (!progress && event.target instanceof Element && !event.target.closest('[data-team-action]')) selectMember(null);
                  }}
                >
                  <div className="mx-auto grid max-w-[920px] justify-items-center">
                    <div data-team-creating={creatingTeam || undefined} className="worker-team-lead flex min-h-[66px] w-full max-w-[300px] items-center gap-3 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2">
                      <span className="worker-team-lead-avatar grid size-[38px] shrink-0 place-items-center rounded-full bg-[var(--surface-chip)]">
                        <Network size={18} aria-hidden />
                      </span>
                      <div className="min-w-0">
                        <div className="truncate text-14 font-semibold" title={leadName}>{t('orca.teamView.lead', { name: leadName })}</div>
                        <div className="flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
                          {lead.agent && <WorkerModelSourceMark
                            label={orcaTeamEngineName(lead.agent, t('newChat.pluginEngines.genericName'), lead.engineName)}
                            agent={lead.agent} providerId={lead.providerId} modelId={lead.modelId}
                            agentDeviceId={lead.agentDeviceId} taskDeviceId={existingMemberHostId}
                            routed={!!lead.modelGroup} remote={!!lead.agentDeviceId} />}
                          <span className="truncate" title={leadSubtitle}>{leadSubtitle}</span>
                        </div>
                      </div>
                    </div>
                    <svg aria-hidden width="2" height={TEAM_LEAD_CONNECTOR_HEIGHT} className="worker-team-lead-line" data-team-creating={creatingTeam || undefined}>
                      <path d={TEAM_LEAD_CONNECTOR_PATH} />
                    </svg>
                    <section
                      aria-label={t('orca.teamView.members')}
                      data-team-creating={creatingTeam || undefined}
                      data-local-columns={computerCount === 1 && !showDevicePicker ? memberColumns(memberCount) : undefined}
                      className="worker-team-members w-full min-w-0 rounded-xl border border-dashed border-[var(--text-tertiary)] px-4 py-4"
                    >
                      <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-2 text-12">
                        <h2 className="font-semibold">{t('orca.teamView.members')}</h2>
                        <span className="text-[var(--text-secondary)]">
                          <span>{t('orca.teamView.computerCount', { count: computerCount })}</span> ·{' '}
                          <span>{t('orca.teamView.memberCount', { count: memberCount })}</span>{(!existingMembers || count > 0) && ` · ${assignmentHint}`}
                        </span>
                        {creatingTeam && (
                          <span className="ml-auto flex items-center gap-1 text-[var(--status-info)]">
                            <TeamCreationSpinner size={10} />{t('orca.teamProgress.creatingTeam')}
                          </span>
                        )}
                        {!creatingTeam && showPeerOrchestrationMemberSlot && (
                          <div className="ml-auto flex shrink-0 items-center" data-team-action>
                            {canOpenPeerOrchestration && (
                              <Button
                                type="button"
                                size="sm"
                                variant="secondary"
                                className="shrink-0 gap-1.5"
                                data-testid="worker-team-peer-orchestration-button"
                                disabled={savingExisting || archivingExistingMember}
                                onClick={() => requestLeaveExisting(() => {
                                  savedTeamScrollTopRef.current = teamScrollRef.current?.scrollTop ?? 0;
                                  openedPeerTeamIdentityRef.current = currentPeerTeamIdentity;
                                  setPeerOrchestrationOpen(true);
                                })}
                              >
                                <Waypoints size={14} aria-hidden />
                                {t('orca.peerLink.entryButton')}
                              </Button>
                            )}
                            {peerOrchestrationEntry.status === 'remote_lead' && (
                              <Tip
                                text={t('orca.peerLink.remoteLeadEntryHint', { device: peerOrchestrationEntry.leadComputerName })}
                                side="bottom"
                              >
                                <span
                                  tabIndex={0}
                                  data-testid="worker-team-peer-orchestration-remote-hint"
                                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-1 text-12 text-[var(--text-secondary)]"
                                >
                                  <Waypoints size={13} aria-hidden />
                                  {t('orca.peerLink.remoteLeadEntryBadge')}
                                </span>
                              </Tip>
                            )}
                            {peerOrchestrationEntry.status === 'unsupported_ssh' && (
                              <Tip
                                text={t('orca.peerLink.sshProjectEntryHint')}
                                side="bottom"
                              >
                                <span
                                  tabIndex={0}
                                  data-testid="worker-team-peer-orchestration-ssh-hint"
                                  className="inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2.5 py-1 text-12 text-[var(--text-secondary)]"
                                >
                                  <Waypoints size={13} aria-hidden />
                                  {t('orca.peerLink.sshProjectEntryBadge')}
                                </span>
                              </Tip>
                            )}
                          </div>
                        )}
                      </div>
                      <div className="worker-team-device-grid" ref={deviceGrid} aria-busy={loadingDevices}>
                        {renderDevice(null)}
                        {visibleDevices.map(renderDevice)}
                        {showDevicePicker && (initialDeviceLoading ? <DevicePlaceholder /> : (
                          <section aria-label={t('orca.teamView.anotherComputer')} className="grid min-w-0 content-start gap-2 rounded-xl border border-dashed border-[var(--text-tertiary)] bg-[var(--canvas-surface)] p-3">
                            <div className="flex min-w-0 items-center gap-2.5 pb-1">
                              <span className="grid size-8 shrink-0 place-items-center rounded-lg border border-dashed border-[var(--border-default)] text-[var(--text-secondary)]">
                                <Plus size={15} aria-hidden />
                              </span>
                              <div className="min-w-0">
                                <h3 className="text-13 font-semibold">{t('orca.teamView.anotherComputer')}</h3>
                                <p className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.anotherComputerHint')}</p>
                              </div>
                            </div>
                            {remainingDevices.map((device) => (
                              <button
                                key={device.deviceId}
                                type="button"
                                data-team-action
                                className="inline-flex min-w-0 items-center gap-1.5 rounded-full border border-[var(--border-default)] px-2.5 py-1.5 text-left text-12 hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)]"
                                aria-label={`${device.name} ${t('orca.createWorker.deviceOnline')}`}
                                title={device.name}
                                disabled={!canAdd || loadingDevices}
                                onClick={() => requestLeaveExisting(() => {
                                  setAutoAddPending(false);
                                  setAddDeviceId(device.deviceId);
                                  onDraftChange((current) => ({
                                    ...current, pinnedDevices: [...new Set([...current.pinnedDevices, device.deviceId])],
                                  }));
                                })}
                              >
                                <PlatformGlyph platform={device.platform} isMobile={false} size={12} />
                                <span className="min-w-0 flex-1 truncate">{device.name}</span>
                                <span className="size-1.5 shrink-0 rounded-full bg-[var(--status-success)]" aria-hidden />
                              </button>
                            ))}
                          </section>
                        ))}
                      </div>
                    </section>
                  </div>
                </div>
                <aside ref={progressRef} tabIndex={progress ? -1 : undefined}
                  aria-label={t(progress ? 'orca.teamProgress.title' : 'orca.teamView.memberSettings')}
                  className={cn('min-w-0 border-t border-[var(--border-default)] p-4 min-[720px]:overflow-y-auto min-[720px]:border-l min-[720px]:border-t-0',
                    !progress && 'worker-team-settings flex flex-col')}>
                  {progress ? progress.details(onOpenLimitSettings) : <>
                    {existing ? (
                      <ExistingWorkerEditor key={existing.id} member={existing} name={existingName} fields={editFields} identityDirty={identityDirty} onChange={(field, fields) => {
                        if (!baseline) return;
                        setIdentityFields({
                          memberId: existing.id,
                          baseline: { ...baseline, ...identityDraft?.baseline, [field]: identityDraft?.touched[field] ? identityDraft.baseline[field] : baseline[field] },
                          touched: { ...identityDraft?.touched, [field]: true },
                          fields,
                        });
                        setIdentityError(undefined);
                        setIdentitySaved(false);
                      }} error={identityError} roleError={roleError} labelError={labelError} saved={identitySaved && !showSaveBar}
                        saveBar={showSaveBar && !narrowSaveBar && <div className="sticky -bottom-4 -mx-4 -mb-4 mt-auto hidden gap-2 border-t border-[var(--border-default)] bg-[var(--surface)] px-4 py-3 min-[720px]:grid">
                          {saveSummary}
                          <div className="flex flex-wrap justify-end gap-2">{saveBarActions}</div>
                        </div>}
                        blocked={savingExisting || archivingExistingMember}
                        runtimeEditor={runtimeEditor} controls={controls}
                        identityReadOnlyReason={identityReadOnlyReason}
                        leadDeviceId={existingMemberHostId}
                        deviceName={existing.executionDeviceId
                          ? displayedDeviceById.get(existing.executionDeviceId)?.name ?? t('orca.rolePill.unknownDevice') : localName}
                        headingRef={editorHeadingRef} onReturn={() => returnToCanvas(existing.id)}
                        liveLeadSessionId={existingLeadSessionId}
                        onOpenSession={onOpenExistingMemberSession && (() => requestLeaveExisting(() => onOpenExistingMemberSession(existing.id)))} />
                    ) : selected ? (
                      <>
                        <div ref={editorHeadingRef} className="mb-1 flex min-w-0 shrink-0 items-center gap-2">
                          <Tip text={t('orca.teamView.returnToCanvas')}>
                            <Button type="button" size="sm" variant="secondary" tone="quiet"
                              className="size-7 shrink-0 px-0 min-[720px]:hidden"
                              aria-label={t('orca.teamView.returnToCanvas')}
                              onClick={() => returnToCanvas(selected.member.id)}>
                              <ArrowUp size={15} aria-hidden />
                            </Button>
                          </Tip>
                          <TeamMemberAvatar bot={selected.companion?.bot} />
                          {selected.member.values.selectedBotKey ? <h2 className="min-w-0 flex-1 text-14 font-medium [overflow-wrap:anywhere]">{selected.name}</h2> : (
                            <TeamChangeRole
                              name={selected.name}
                              currentRole={selected.member.values.selectedRole}
                              roles={roleChoices}
                              roleLabel={roleLabel}
                              removeRole={removeRole}
                              onChoose={(role, customRole) => replaceMemberRole(selected.member.id, role, customRole)}
                            />
                          )}
                          <span className="ml-auto shrink-0 rounded-full border border-[var(--border-default)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">
                            {selected.member.values.selectedBotKey ? t('orca.teamView.companionBadge') : t('orca.createWorker.plainWorker')}
                          </span>
                        </div>
                        <p className="mb-4 shrink-0 truncate text-12 text-[var(--text-secondary)]" title={loadingDevices && selectedExecutionId ? undefined : selectedDeviceName}>
                          {loadingDevices && selectedExecutionId ? t('bots.cloud.loadingDevices') : selectedDeviceSubtitle}
                        </p>
                        {!loadingDevices && (selected.validationWarning || selected.favoriteIssues.length > 0) && (
                          <p role="status" className="mb-3 text-12 text-[var(--warning-fg)]">
                            {selected.validationWarning ?? memberIssue(selected.favoriteIssues)}
                          </p>
                        )}
                        {!prepareAllMembers && <Editor key={selected.member.id} member={selected.member} singleDevice={singleDevice}
                          companionPending={companionPending}
                          companionChoices={companionsForDevice(selected.member.values.executionDeviceId, selected.member.values.selectedBotKey)} onChange={updateSelectedMember} voiceRef={voiceRef} settlingVoice={settlingVoice} />}
                      </>
                    ) : (
                      <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-2 text-center">
                        <span aria-hidden className="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-[var(--border-default)] text-[var(--text-secondary)]">
                          <Users size={22} />
                        </span>
                        <h2 className="text-14 font-medium">
                          {t('orca.teamView.selectMember')}
                        </h2>
                        {showAppendEmptyState && (
                          <DisabledTeamActionTip label={t('orca.teamView.addMember')} reason={addCapacityBlockedReason}>
                            <Button type="button" size="sm" variant="secondary" className="disabled:pointer-events-none"
                              aria-haspopup="dialog" aria-expanded={canAdd && addDeviceId === null} disabled={!canAdd} onClick={() => {
                                localAddTriggerRef.current?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
                                setAddMemberOpen(null, true);
                              }}>
                              <Plus size={15} aria-hidden />{t('orca.teamView.addMember')}
                            </Button>
                          </DisabledTeamActionTip>
                        )}
                      </div>
                    )}
                    {prepareAllMembers && cards.map(({ member }) => (
                      <Editor
                        key={member.id}
                        member={member}
                        singleDevice={singleDevice}
                        inactive={member.id !== selectedId}
                        companionPending={member.id === selectedId && companionPending}
                        companionChoices={member.id === selectedId ? companionsForDevice(member.values.executionDeviceId, member.values.selectedBotKey) : undefined}
                        onChange={member.id === selectedId ? updateSelectedMember : (update) => updateMember(member.id, update)}
                        voiceRef={member.id === selectedId ? voiceRef : null}
                        settlingVoice={settlingVoice}
                      />
                    ))}
                    {selected && <div className="mt-auto pt-3"><Button
                      size="sm"
                      variant="secondary"
                      tone="quiet"
                      className="px-0 text-[var(--error-fg)]"
                      aria-label={t('orca.teamView.removeMember', { name: selected.name })}
                      onClick={() => removeMember(selected.member.id)}
                    >{t('orca.teamView.removeSelectedMember')}</Button></div>}
                  </>}
                </aside>
              </div>
            </div>
            <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--border-default)] px-4 py-3">
              {showSaveBar && narrowSaveBar && <div className="flex w-full flex-wrap items-center justify-end gap-2 min-[720px]:hidden">
                {saveSummary && <div className="w-full">{saveSummary}</div>}
                <span className="mr-auto min-w-0 text-12 text-[var(--text-secondary)]">
                  {t('orca.teamView.existingEdit.editingMember', { name: existingName })}
                </span>
                {saveBarActions}
              </div>}
              {progress ? progress.actions : <div className={showSaveBar && narrowSaveBar ? 'hidden min-[720px]:contents' : 'contents'}>
                {!cancelEmpty && (
                  <div className="mr-auto flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <p role={footerWarning || reachesLimit ? 'status' : undefined}
                      className="grid min-w-0 grid-cols-[minmax(0,1fr)] text-12 text-[var(--text-secondary)]">
                      <span aria-hidden={showFooterLoading || undefined} className={cn('col-start-1 row-start-1 flex items-center gap-1.5', showFooterLoading && 'invisible')}>
                        {footerWarning ? <TriangleAlert size={14} className="shrink-0 text-[var(--warning-fg)]" aria-hidden />
                          : waitForLead && <Clock3 size={13} className="shrink-0" aria-hidden />}
                        <span>{footerWarning ?? footerHint ?? (waitForLead ? t('orca.teamView.waitForLead') : null)}</span>
                      </span>
                      {!footerWarning && !reachesLimit && <span role={showFooterLoading ? 'status' : undefined}
                        aria-hidden={!showFooterLoading || undefined}
                        data-loading-hint={showFooterLoading ? undefined : loadingHint}
                        className={cn('col-start-1 row-start-1 self-center', !showFooterLoading && 'invisible before:content-[attr(data-loading-hint)]')}>
                        {showFooterLoading ? loadingHint : null}
                      </span>}
                    </p>
                    {showsLimitHint && onOpenLimitSettings && (
                      <Button type="button" size="xs" variant="secondary" onClick={() => {
                        void afterVoiceSettles(() => onOpenLimitSettings());
                      }}>{t('orca.rolePill.settingsCollaboration')}</Button>
                    )}
                  </div>
                )}
                {!existingMembers && favorites.available && count > 0 && <div className={cn('flex min-w-0 items-center',
                  updateFavorite && 'h-7 shrink-0 rounded-full border border-[var(--border-default)]')}>
                  <FavoriteStar
                    text
                    saved={!!favorites.saved}
                    name={favorites.saved?.name}
                    updateName={updateFavorite?.name}
                    disabled={favoriteSaveDisabled}
                    onClick={(trigger) => favorites.saved
                      ? requestFavoriteRemoval(favorites.saved.id, trigger) : saveFavorite(updateFavorite ? 'update' : 'new')}
                  />
                  {updateFavorite && <DropdownMenu modal={false}>
                    <DropdownMenuTrigger asChild>
                      <Button type="button" size="sm" variant="secondary" tone="quiet" className="h-full w-8 rounded-s-none border-s-[var(--border-default)] px-0 focus-visible:ring-inset [--button-face-outset:0px]"
                        disabled={favoriteSaveDisabled} aria-label={t('orca.teamView.favorites.saveOptions')}>
                        <ChevronDown size={14} aria-hidden />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent portalContainer={dialogContent} side="top" align="end" className="z-modal-popover-nested max-w-[320px]">
                      <DropdownMenuItem title={updateFavorite.name} onSelect={() => saveFavorite('update')}>
                        <span className="min-w-0 flex-1 truncate">{t('orca.teamView.favorites.updateMenu', { name: updateFavorite.name })}</span>
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => saveFavorite('new')}>{t('orca.teamView.favorites.saveAsNew')}</DropdownMenuItem>
                    </DropdownMenuContent>
                  </DropdownMenu>}
                </div>}
                {cancelEmpty ? <Button type="button" size="md" variant="secondary" disabled={settlingVoice || favorites.pending}
                  onClick={cancelEmpty}>{t('orca.newTaskTeam.cancelTeam')}</Button> : canFinish
                  ? <Button type="button" size="md" variant="secondary" disabled={savingExisting || archivingExistingMember || settlingVoice} onClick={close}>
                    {t('orca.teamProgress.done')}
                  </Button> : <DisabledTeamActionTip label={submitText} reason={submitBlockedReason}>
                  <Button size="md" variant="cta" palette="confirmation" className="disabled:pointer-events-none" disabled={!canSubmit || settlingVoice || favorites.pending} onClick={() => {
                    if (!canSubmit || favorites.pending) return;
                    void afterVoiceSettles((stopped) => {
                      const latest = latestView.current;
                      if (!latest.canSubmit) return;
                      const members = updateStoppedTask(latest.draft.members, stopped);
                      if (!stopped || members.some((member) => member.id === stopped.id && latest.validateMember(member.values, member.id))) {
                        latest.onSubmit(members, latest.cards.map(({ name }) => name));
                      }
                    });
                  }}>
                    {submitText}
                  </Button>
                </DisabledTeamActionTip>}
              </div>}
            </footer>
            </>}
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
      <ConfirmDialog
        open={Boolean(leaveExisting)}
        onOpenChange={next => { if (!next) setLeaveExisting(null); }}
        title={t('orca.teamView.existingEdit.unsaved')}
        description={[
          t('orca.teamView.existingEdit.leaveHint', { name: existingName }),
          fullAccessWarning ? t('orca.teamView.existingEdit.fullAccessInlineHint') : null,
        ].filter(Boolean).join(' ')}
        cancelText={t('orca.teamView.existingEdit.continue')}
        tertiaryText={t('orca.teamView.existingEdit.discard')}
        confirmText={t('orca.teamView.existingEdit.saveAndContinue')}
        confirmDisabled={!canSaveExisting}
        onTertiary={discardExistingAndLeave}
        onConfirm={async () => {
          setLeaveExisting(null);
          if (await saveExisting()) leaveExisting?.();
        }}
      />
      {removal && (
        <ConfirmDialog
          open
          onOpenChange={(next) => { if (!next && !confirmingFavoriteRemoval.current) setFavoriteRemoval(null); }}
          title={t('orca.teamView.favorites.removeConfirmTitle')}
          description={t('orca.teamView.favorites.removeConfirmBody', { name: removal.name })}
          confirmText={t('orca.teamView.favorites.removeConfirm')}
          confirmVariant="destructive"
          loading={favorites.pending || settlingVoice}
          restoreFocusTarget={() => favoriteRemovalTrigger.current}
          onConfirm={confirmFavoriteRemoval}
        />
      )}
    </Dialog.Root>
  );
}

function ExistingTeamMemberCard({
  member, name, selected, showingProgress, saving, archiving, archiveLabel, liveLeadSessionId, hostId, onSelect, onArchive,
}: {
  member: WorkerTeamExistingMember;
  name: string;
  selected: boolean;
  showingProgress: boolean;
  saving: boolean;
  archiving: boolean;
  archiveLabel?: string;
  liveLeadSessionId?: string;
  hostId?: string;
  onSelect: (id: string) => void;
  onArchive: () => void;
}) {
  const { t } = useTranslation();
  const live = useTeamMemberLiveStatus(liveLeadSessionId, member.id, hostId);
  const badge = t('orca.teamView.alreadyOnTeam');
  const running = live?.running === true;
  const hasModel = Boolean(member.modelId || member.modelGroupRouteName);
  const model = hasModel ? <ExistingMemberModel member={member} leadDeviceId={hostId} running={running} /> : null;
  const modelRow = Boolean(member.projectLabel && model);
  const indicator = live?.kind ? <SidebarRightStatusIndicator kind={live.kind} isActive={false} /> : null;
  const inlineIndicator = !modelRow && indicator;
  return (
    <div data-team-action data-existing-team-member data-team-member-live={live?.kind ?? undefined} role="group" aria-label={name}
      onClick={event => {
        if (!saving && !showingProgress && event.target instanceof Element && !event.target.closest('button')) onSelect(member.id);
      }}
      className={cn('relative grid min-w-0 content-start gap-1 rounded-xl border px-3 py-2.5 text-[var(--text-secondary)]',
        !saving && !showingProgress && 'cursor-pointer',
        selected || showingProgress ? 'bg-[var(--surface-elevated-soft)]' : 'bg-[var(--surface-elevated)] hover:bg-[var(--surface-hover)]',
        selected ? 'border-[var(--focus-ring)] ring-1 ring-[var(--focus-ring)]' : 'border-[var(--border-default)]')}>
      <span className="flex min-w-0 items-start gap-1.5 text-13 font-medium leading-[1.54]">
        <span className="inline-flex h-5 shrink-0 items-center"><TeamMemberAvatar bot={member.avatar} breathing={running && !hasModel} /></span>
        <span className="flow-root min-w-0 flex-1">
          {(member.permissionMode || archiveLabel || !showingProgress) && <span className={cn(
            'float-end flex h-5 items-center gap-1', (member.permissionMode || archiveLabel) && 'ms-1.5',
          )}>
            {!showingProgress && <button type="button" data-team-member-id={member.id}
              aria-label={name} aria-pressed={selected} disabled={saving}
              className="absolute inset-0 cursor-pointer rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              onClick={() => onSelect(member.id)} />}
            {member.permissionMode && <span className="relative z-raised inline-flex"><MemberPermissionIcon mode={member.permissionMode} /></span>}
            {archiveLabel && <Tip text={archiveLabel}>
              <Button type="button" size="xs" variant="secondary" tone="quiet"
                className="relative z-raised -me-1.5 size-6 shrink-0 px-0"
                aria-label={archiveLabel} disabled={archiving || saving}
                onClick={onArchive}>
                <Archive size={13} aria-hidden />
              </Button>
            </Tip>}
          </span>}
          <span title={name} aria-hidden className="relative break-keep text-[var(--text-primary)] [overflow-wrap:anywhere]">{name}</span>
        </span>
      </span>
      {modelRow && <div className="flex min-w-0 items-center gap-1.5">
        {model}
        {indicator && <span data-team-member-status-slot className="relative z-raised -me-1.5 ms-auto grid w-6 shrink-0 place-items-center">{indicator}</span>}
      </div>}
      <div className="flex min-w-0 items-center gap-1.5">
        {member.projectLabel ? <span className="relative flex min-w-0 items-center gap-1.5 text-12">
          <Folder size={13} className="shrink-0" aria-hidden />
          <span title={member.projectPath ?? member.projectLabel} className="truncate">{member.projectLabel}</span>
        </span> : model}
        {inlineIndicator && <span data-team-member-status-slot className="relative z-raised ms-auto grid size-4 shrink-0 place-items-center">{indicator}</span>}
        <Tip text={badge}>
          <span role="img" aria-label={badge} className={cn('relative z-raised -me-1.5 grid w-6 shrink-0 place-items-center', !inlineIndicator && 'ms-auto')}>
            <UserCheck size={13} aria-hidden />
          </span>
        </Tip>
      </div>
    </div>
  );
}

function ExistingMemberModel({ member, leadDeviceId, running = false }: { member: WorkerTeamExistingMember; leadDeviceId?: string; running?: boolean }) {
  const { t } = useTranslation();
  const modelName = useWorkerModelName(member, leadDeviceId);
  const label = [modelName,
    member.effort && t(`effortLevels.${member.effort}`, { defaultValue: member.effort })].filter(Boolean).join(' · ');
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-12">
      {member.agent && <WorkerModelSourceMark
        label={orcaTeamEngineName(member.agent, t('newChat.pluginEngines.genericName'))}
        agent={member.agent} providerId={member.providerId} modelId={member.modelId}
        agentDeviceId={member.agentDeviceId} taskDeviceId={member.executionDeviceId ?? leadDeviceId}
        routed={!!member.modelGroupRouteName} remote={!!member.agentDeviceId || !!member.executionDeviceId}
        className={running ? 'text-[var(--warning-accent)] session-status-breathing' : undefined} />}
      <span title={label} className="relative truncate">{label}</span>
    </span>
  );
}

function TeamMemberAvatar({ bot, breathing = false }: { bot?: BotAvatarProps['bot']; breathing?: boolean }) {
  if (!bot) return <SquareTerminal size={15} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />;
  const avatar = <BotAvatar bot={bot} size="xs" className="h-[18px] w-[18px] shrink-0 text-10" />;
  return breathing ? <span data-team-member-avatar-breathing className="inline-flex shrink-0 session-status-breathing">{avatar}</span> : avatar;
}

function DevicePlaceholder({ columns = 1 }: { columns?: number }) {
  const { t } = useTranslation();
  return (
    <div style={{ gridColumn: `span min(${columns}, var(--canvas-columns))` }}
      className="flex min-w-0 flex-col gap-2 rounded-xl border border-dashed border-[var(--border-default)] p-3">
      <span className="flex h-10 items-center text-12 text-[var(--text-secondary)]">{t('bots.cloud.loadingDevices')}</span>
      {[0, 1, 2].map(row => <div key={row} aria-hidden className="h-8 rounded-full bg-[var(--surface-chip)]" />)}
    </div>
  );
}

function DeviceStatus({ status, protocol, creating, description }: {
  status: 'online' | 'offline' | 'needsUpdate';
  protocol?: ProtocolKind;
  creating?: boolean;
  description?: string;
}) {
  const { t } = useTranslation();
  const label = t(status === 'online' ? 'orca.createWorker.deviceOnline'
    : status === 'needsUpdate' ? 'orca.createWorker.deviceNeedsUpdate' : 'ccAgent.sidebar.deviceGroup.offline');
  const tooltip = protocolKindLabel(protocol, t) ?? description;
  return (
    <Tip text={tooltip}>
      <span tabIndex={protocol ? 0 : undefined} className="flex min-w-0 items-center gap-1 text-12 text-[var(--text-secondary)]">
        {creating ? <TeamCreationSpinner size={10} /> : (
          <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full',
            status === 'online' ? 'bg-[var(--status-success)]'
              : status === 'needsUpdate' ? 'bg-[var(--warning-fg)]' : 'bg-[var(--text-tertiary)]')} />
        )}
        <span className="truncate">{label}</span>
        {creating && <span className="sr-only">{t('orca.teamProgress.status.creating')}</span>}
      </span>
    </Tip>
  );
}

interface TeamRoleOptionsProps {
  roles: readonly string[];
  roleLabel: (role: string) => string;
  onChoose: (role: string, customRole: boolean) => void;
  currentRole?: string | null;
  removeRole?: (role: string) => Promise<void>;
}

function TeamRoleOptions({ roles, roleLabel, onChoose, currentRole, removeRole }: TeamRoleOptionsProps) {
  const [custom, setCustom] = useState(false);
  const [customRole, setCustomRole] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (custom) input.current?.focus();
  }, [custom]);

  return (
    <WorkerRoleField
      listedRoles={roles}
      displayName={roleLabel}
      selectedRole={custom ? null : currentRole ?? ''}
      customRole={customRole}
      rolesEditable={!!removeRole}
      isSubmitting={false}
      roleInputRef={input}
      selectRole={(role) => role === null ? setCustom(true) : onChoose(role, false)}
      removeRole={(role) => removeRole?.(role)}
      onCustomRoleChange={setCustomRole}
      onConfirmCustomRole={() => {
        const name = resolveCustomWorkerRole(customRole, roleLabel);
        if (name) onChoose(name, !roles.includes(name));
      }}
    />
  );
}

function TeamChangeRole({ name, currentRole, roles, roleLabel, onChoose, removeRole }: TeamRoleOptionsProps & { name: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const label = name || t('orca.teamView.chooseRole');
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="inline-flex min-w-0 items-center gap-1 text-14 font-medium"
          title={label} aria-label={name ? t('orca.teamView.changeRole', { name }) : label}>
          <span className="truncate">{label}</span><ChevronDown size={14} className="shrink-0" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} className={TEAM_POPOVER_CLASS} aria-label={t('orca.createWorker.roleLabel')} onEscapeKeyDown={preventCompositionEscape}>
        <TeamRoleOptions roles={roles} roleLabel={roleLabel} currentRole={currentRole} removeRole={removeRole} onChoose={(role, customRole) => {
          setOpen(false);
          onChoose(role, customRole);
        }} />
      </PopoverContent>
    </Popover>
  );
}

function MemberPermissionIcon({ mode, followingDefault, descriptionId, engineDescription }: {
  mode: WorkerTeamMemberPermission['mode'];
  followingDefault?: boolean;
  descriptionId?: string;
  engineDescription?: string;
}) {
  const { t } = useTranslation();
  const Icon = permissionModeIcon(mode);
  const modeLabel = t(`newChat.permissionSelector.modes.codex.${mode}.label`);
  const label = t('orca.teamView.memberPermissionLabel', {
    mode: followingDefault ? t('orca.createWorker.permissionFollowingDefault', { mode: modeLabel }) : modeLabel,
  });
  return <Tip text={label}>
    <span className={cn('inline-flex shrink-0',
      mode === 'bypassPermissions' ? 'text-[var(--warning-fg)]' : 'text-[var(--text-secondary)]')}>
      <Icon size={13} role="img" aria-label={label} />
      {descriptionId && <span id={descriptionId} className="sr-only">{[engineDescription, label].filter(Boolean).join(' · ')}</span>}
    </span>
  </Tip>;
}

function DisabledTeamActionTip({ label, reason, children }: {
  label: string;
  reason?: string;
  children: ReactElement<{ 'aria-description'?: string }>;
}) {
  return <Tooltip.Provider>
    <Tooltip.Root disableHoverableContent>
      <Tooltip.Trigger asChild>
        <span role={reason ? 'group' : undefined} tabIndex={reason ? 0 : undefined}
          aria-label={reason ? label : undefined} aria-disabled={reason ? true : undefined} aria-description={reason}
          data-team-action={reason ? true : undefined}
          className={reason
            ? 'inline-flex min-w-0 rounded-lg outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]'
            : 'contents'}
          onPointerMove={(event) => { if (!reason) event.preventDefault(); }}
          onFocus={(event) => { if (!reason) event.preventDefault(); }}>
          {cloneElement(children, { 'aria-description': reason })}
        </span>
      </Tooltip.Trigger>
      {reason && <Tooltip.Content>{reason}</Tooltip.Content>}
    </Tooltip.Root>
  </Tooltip.Provider>;
}

function TeamAddMember({
  label, name, description, roles, roleLabel, companions, open, onOpenChange, triggerRef, blockedReason, refreshing, onAddRole, onAddCompanion, portalContainer, removeRole,
}: {
  label: string;
  name: string;
  description: ReactNode;
  roles: readonly string[];
  roleLabel: (role: string) => string;
  companions: readonly SelectableCompanion[];
  open: boolean;
  onOpenChange: (next: boolean) => void;
  triggerRef?: Ref<HTMLButtonElement>;
  blockedReason?: string;
  refreshing: boolean;
  portalContainer: HTMLElement | null;
  onAddRole: TeamRoleOptionsProps['onChoose'];
  removeRole?: TeamRoleOptionsProps['removeRole'];
  onAddCompanion: (choice: SelectableCompanion) => void;
}) {
  const { t } = useTranslation();
  const [companionKey, setCompanionKey] = useState<string | null>(null);
  const selectedCompanion = companions.find((companion) => companion.key === companionKey);
  useEffect(() => {
    if (!open) setCompanionKey(null);
  }, [open]);
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <DisabledTeamActionTip label={label} reason={blockedReason}>
        <PopoverTrigger asChild>
          <Button
            ref={triggerRef}
            type="button"
            variant="secondary"
            className="w-full rounded-lg bg-[var(--surface-chip)] disabled:pointer-events-none data-[state=open]:[--button-face-border:var(--focus-ring)]"
            data-team-action
            disabled={!!blockedReason}
            aria-label={label}
          >
            <Plus size={15} aria-hidden />{t('orca.teamView.addMember')}
          </Button>
        </PopoverTrigger>
      </DisabledTeamActionTip>
      <PopoverContent portalContainer={portalContainer} collisionBoundary={portalContainer ?? undefined}
        align="start" sideOffset={10} collisionPadding={12} updatePositionStrategy="always" className={TEAM_ADD_POPOVER_CLASS}
        aria-label={label} data-team-action data-team-add-popover onEscapeKeyDown={preventCompositionEscape}>
        <div className="mb-4 flex min-w-0 items-start justify-between gap-2">
          <div className="min-w-0">
            <h2 className="truncate text-15 font-semibold">{t('orca.teamView.addToComputer', { name })}</h2>
            <div className="text-12 text-[var(--text-secondary)]">{description}</div>
          </div>
          <Button size="sm" variant="secondary" tone="quiet" className="size-7 shrink-0 px-0"
            aria-label={t('orca.teamView.closeAddMember')} onClick={() => onOpenChange(false)}>
            <X size={14} aria-hidden />
          </Button>
        </div>
        {companions.length || companionKey !== null ? (
          <WorkerMemberField eligibleCompanions={companions} selectedCompanionKey={companionKey} wrapCompanionNames
            selectCompanion={(companion) => setCompanionKey(companion?.key ?? null)} />
        ) : (
          <div className="mb-4">
            <p className="mb-2 text-12 text-[var(--text-secondary)]">{t('orca.createWorker.memberLabel')}</p>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-3 py-1.5 text-13">
              <Bot size={14} aria-hidden />{t('orca.createWorker.plainWorker')}
            </span>
          </div>
        )}
        <fieldset disabled={refreshing} className="min-w-0">
          {companionKey !== null ? (
            <Button type="button" size="sm" variant="secondary" className="mb-4" disabled={refreshing || !selectedCompanion?.supported} onClick={() => {
              if (refreshing || !selectedCompanion?.supported) return;
              onOpenChange(false);
              onAddCompanion(selectedCompanion);
            }}>{t('orca.teamView.addMember')}</Button>
          ) : <TeamRoleOptions roles={roles} roleLabel={roleLabel} removeRole={removeRole} onChoose={(role, customRole) => {
            if (refreshing) return;
            onOpenChange(false);
            onAddRole(role, customRole);
          }} />}
        </fieldset>
        <p className="text-12 text-[var(--text-secondary)]">{t(refreshing ? 'bots.cloud.loadingDevices' : 'orca.teamView.addMemberHint')}</p>
      </PopoverContent>
    </Popover>
  );
}
