import * as Dialog from '@radix-ui/react-dialog';
import { displayNameOfStoredModelId, getModel } from '@cindy/model-providers';
import { Bot, ChevronDown, Clock3, Folder, GitBranch, Monitor, Network, Plus, SquareTerminal, TriangleAlert, Users, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ComponentType, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { modelCatalogKey } from '../../../shared/controlledModelCatalog';
import { selfDeviceName } from '@/components/settings/deviceLabels';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select } from '@/components/ui/select';
import { Tip } from '@/components/ui/tooltip';
import { BotAvatar, type BotAvatarProps } from '@/features/bots/BotAvatar';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import { PlatformGlyph } from '@/features/remote-connection-v2/PlatformGlyph';
import { protocolKindLabel, type ProtocolKind } from '@/features/remote-connection-v2/topologyPresentation';
import { useAgentCapabilities, useCachedLocalWorkerHostCapabilities } from '@/hooks/useAgentCapabilities';
import { useDeviceProviders } from '@/hooks/useDeviceProviders';
import { useProviders } from '@/hooks/useProviders';
import { useCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { pathBasename } from './sidebar/sessionWorktreeInfo';
import './worker-team-view.css';
import { cn } from '@/lib/utils';
import { TeamCreationSpinner, type WorkerTeamCreationProgress } from './OrcaTeamEnableProgress';
import { WorkerMemberField, WorkerRoleField, type SelectableCompanion } from './WorkerFormFields';
import { OrcaTeamEngineMark, orcaTeamEngineName } from './OrcaTeamEngineMark';
import type { WorkerTeamEditorProps, WorkerTeamTaskVoice } from './WorkerTeamMemberFields';
import { FavoriteStar, TeamFavoriteRows, useWorkerTeamFavorites } from './WorkerTeamFavorites';
import {
  restoreWorkerTeamFavoriteMember,
  unavailableFavoriteMemberFields,
  type FavoriteMemberField,
  type WorkerTeamFavoritesContext,
} from './workerTeamFavoriteDraft';
import type { WorkerDraftValues, WorkerMemberDraft } from './workerFormDraft';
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
  type WorkerTeamMemberSeed,
} from './workerTeamDraft';

type TemplateId = (typeof WORKER_TEAM_TEMPLATES)[number]['id'];
type StoppedTask = { id: string; initialTask: string };

const TEAM_ADD_POPOVER_CLASS = 'z-modal-popover-nested max-h-[var(--radix-popover-content-available-height)] w-[520px] max-w-[var(--radix-popover-content-available-width)] overflow-y-auto overscroll-contain rounded-xl p-5';
const TEAM_POPOVER_CLASS = 'z-modal-popover-nested max-h-[var(--radix-popover-content-available-height)] w-[min(340px,calc(100vw-32px))] overflow-y-auto overscroll-contain';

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
  existingMemberHostId?: string;
  draftMemoryScope?: WorkerTeamDraftScope | null;
  onDraftChange: Dispatch<SetStateAction<WorkerTeamDraft>>;
  devices: readonly WorkerTeamDevice[];
  roles: readonly string[];
  companions: readonly SelectableCompanion[];
  limits: WorkerTeamLimits | null;
  restoreMember: (seed: WorkerTeamMemberSeed) => WorkerDraftValues;
  changeRole: (draft: WorkerDraftValues, role: string) => WorkerDraftValues;
  validateMember: (draft: WorkerDraftValues, id: string) => boolean;
  memberError?: (id: string) => string | undefined;
  memberNotice?: (id: string) => string | undefined;
  modelLabel: (draft: WorkerDraftValues, id: string) => string | undefined;
  engineName?: (id: string) => string | undefined;
  Editor: ComponentType<WorkerTeamEditorProps>;
  favoritesContext?: WorkerTeamFavoritesContext;
  onSubmit: (members: readonly WorkerMemberDraft[], displayNames: readonly string[]) => void;
  title?: string;
  submitLabel?: string;
  submitHint?: string;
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
  companion: SelectableCompanion | null;
  avatar?: BotAvatarProps['bot'];
  engineName?: string;
  followsCompanionModel?: boolean;
  favoriteIssues: readonly FavoriteMemberField[];
  valid: boolean;
  error?: string;
  notice?: string;
}

export function WorkerTeamView({
  open, onClose, lead, draft, existingMembers, existingMemberHostId, draftMemoryScope = null, onDraftChange, devices, roles, companions, limits,
  restoreMember, changeRole, validateMember, memberError, memberNotice, modelLabel, engineName, Editor, favoritesContext, onSubmit, title, headerControls,
  prepareAllMembers = false, submitLabel, submitHint, autoOpenAddMember = false, activeCreationDeviceIds, memberStatus, progress,
}: WorkerTeamViewProps) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const nextId = useRef(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [templateId, setTemplateId] = useState<TemplateId | 'blank' | null>(null);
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
  const [dialogContent, setDialogContent] = useState<HTMLDivElement | null>(null);
  const [autoAddPending, setAutoAddPending] = useState(false);
  const settlingVoiceRef = useRef(false);
  const settlingDraftScope = useRef<(() => boolean) | undefined>(undefined);
  const voiceRef = useRef<WorkerTeamTaskVoice>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const progressRef = useRef<HTMLElement | null>(null);
  const showingProgress = Boolean(progress);
  const creatingTeam = progress?.running === true;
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
    }
  }, [open]);
  const roleChoices = [...new Set([...roles, ...draft.customRoles])];
  const builtinRoleName = (role: string) => t(`orca.createWorker.templates.${role}.name`);
  const roleLabel = (role: string) => BUILTIN_WORKER_ROLES.includes(role) ? builtinRoleName(role) : role;
  const deviceById = new Map(devices.map((device) => [device.deviceId, device]));
  const companionByKey = new Map(companions.map((companion) => [companion.key, companion]));
  const memberName = ({ values }: WorkerMemberDraft) => {
    const selected = values.selectedBotKey ? companionByKey.get(values.selectedBotKey) : undefined;
    if (values.selectedBotKey) return selected?.name ?? t('orca.teamView.companionUnavailable');
    return values.selectedRole ? roleLabel(values.selectedRole) : values.customRole;
  };
  const names = draft.members.map(memberName);
  const localFavoritesHost = favoritesContext?.leadIsOnCurrentComputer ?? (lead.computer?.isCurrent === true);
  const needsLocalCapabilities = localFavoritesHost && favoritesContext?.capabilities?.supportsOrcaWorkerProject === undefined;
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
    updateMembers: (update) => onDraftChange((current) => {
      const members = update(current.members);
      return members === current.members ? current : { ...current, members };
    }),
    setupName: (members) => members.map(memberName).join(' + '),
    appending: existingMembers !== undefined,
    validateMember: ({ id, values }) => validateMember(values, id),
    memberAvailable: ({ values }) => unavailableFavoriteMemberFields(values, devices, companions).length === 0,
    deviceAvailable: (deviceId) => {
      const device = deviceById.get(deviceId);
      return device?.online === true && device.supported;
    },
  });
  const occupiedNames = new Set(existingMembers?.map(({ name }) => name));
  const cards: TeamMemberCard[] = draft.members.map((member, index) => {
    const { values } = member;
    const companion = values.selectedBotKey ? companionByKey.get(values.selectedBotKey) ?? null : null;
    const presentation = progress?.canvas?.members[member.id];
    if (presentation) {
      return { member, companion, ...presentation, favoriteIssues: [], valid: true };
    }
    const device = values.executionDeviceId ? deviceById.get(values.executionDeviceId) : undefined;
    const available = values.executionDeviceId === null || !!(device?.online && device.supported);
    const companionAvailable = !values.selectedBotKey || (
      companion?.supported === true && companion.deviceId === values.executionDeviceId
      && (companion.kind === 'local' || device?.supportsCompanionWorker === true)
    );
    const validDraft = validateMember(values, member.id);
    const favoriteIssues = favorites.getIssues(member);
    if (favorites.available) favoriteIssues.push(...unavailableFavoriteMemberFields(values, devices, companions));
    if (favorites.changed || favorites.matched) {
      if (!validDraft && !favoriteIssues.length) favoriteIssues.push('model');
    }
    const name = names[index];
    let appendName = name;
    if (existingMembers) {
      for (let suffix = 2; occupiedNames.has(appendName); suffix++) appendName = `${name} ${suffix}`;
      occupiedNames.add(appendName);
    }
    const repeated = !existingMembers && !values.selectedBotKey && names.filter((label, i) => label === name && !draft.members[i].values.selectedBotKey).length > 1;
    const number = repeated
      ? names.slice(0, index + 1).filter((label, i) => label === name && !draft.members[i].values.selectedBotKey).length
      : null;
    return {
      member,
      name: number === null ? appendName : `${name} ${number}`,
      model: modelLabel(values, member.id),
      companion,
      favoriteIssues,
      valid: validDraft && available && companionAvailable && !favoriteIssues.length,
      error: memberError?.(member.id),
      notice: memberNotice?.(member.id),
    };
  });
  const selected = cards.find(({ member }) => member.id === selectedId);
  const count = draft.members.length;
  const total = (limits?.activeCount ?? 0) + count;
  const full = limits !== null && total >= limits.hardLimit;
  const softLimit = limits?.softLimit;
  const aboveSoftLimit = softLimit !== undefined && total > softLimit;
  const invalidMember = cards.some((card) => !card.valid);
  const canSubmit = limits !== null && count > 0 && total <= limits.hardLimit && !invalidMember && !cards.some(card => card.error);
  const latestView = useRef({ draft, cards, limits, canSubmit, open, onSubmit, validateMember, favorites });
  latestView.current = { draft, cards, limits, canSubmit, open, onSubmit, validateMember, favorites };
  const canAdd = fitsTeamSize(limits, count + 1);
  const limitsReady = limits !== null;
  useEffect(() => {
    if (!open || !autoAddPending || (count === 0 && !limitsReady)) return;
    setAutoAddPending(false);
    if (count === 0 && canAdd) setAddDeviceId(null);
  }, [open, autoAddPending, count, limitsReady, canAdd]);
  const selectedCompanionKeys = new Set(draft.members.map(({ values }) => values.selectedBotKey));
  const availableCompanions = companions.filter((companion) => {
    if (selectedCompanionKeys.has(companion.key) || !companion.supported) return false;
    if (companion.kind === 'local') return true;
    const device = deviceById.get(companion.deviceId);
    return device?.online === true && device.supported && device.supportsCompanionWorker === true;
  });

  const deviceDirectory = useDeviceLinkDeviceList();
  const authDeviceId = useCurrentAuthDeviceId();
  const currentComputer = lead.computer?.isCurrent === true
    ? deviceDirectory?.find(device => device.isSelf)
      ?? deviceDirectory?.find(device => device.deviceId === authDeviceId)
    : undefined;
  const currentComputerName = currentComputer && (currentComputer.name.trim() || currentComputer.selfName?.trim())
    ? selfDeviceName(currentComputer) : undefined;
  const localLabel = t('orca.createWorker.thisComputer');
  const localName = currentComputerName || lead.computer?.name || localLabel;
  const localPlatform = currentComputer?.platform ?? lead.computer?.platform ?? null;
  const localDescription = lead.computer?.isCurrent === false
    ? t('orca.createWorker.leadComputer')
    : t('orca.teamView.localComputerDescription');
  const leadLocation = lead.computer?.isCurrent === false ? lead.computer.name : localLabel;
  const leadSubtitle = [lead.modelLabel, leadLocation].filter(Boolean).join(' · ');
  const usedDeviceIds = new Set(draft.members.map(({ values }) => values.executionDeviceId));
  const visibleIds = new Set([
    ...usedDeviceIds, ...draft.pinnedDevices, ...(existingMembers?.map(({ executionDeviceId }) => executionDeviceId) ?? []),
  ]);
  const addDevice = addDeviceId == null ? undefined : deviceById.get(addDeviceId);
  const canKeepAddOpen = canAdd && (addDeviceId === null || (
    addDeviceId !== undefined && visibleIds.has(addDeviceId) && addDevice?.online === true && addDevice.supported
  ));
  useEffect(() => {
    if (addDeviceId !== undefined && !canKeepAddOpen) setAddDeviceId(undefined);
  }, [addDeviceId, canKeepAddOpen]);
  const unavailableDevices: WorkerTeamDevice[] = [...visibleIds]
    .filter((deviceId): deviceId is string => deviceId !== null && !deviceById.has(deviceId))
    .map((deviceId) => ({
      deviceId, name: t('orca.rolePill.unknownDevice'), platform: null, supported: false, online: false,
    }));
  const visibleDevices = [...devices.filter(({ deviceId }) => visibleIds.has(deviceId)), ...unavailableDevices];
  const remainingDevices = devices.filter(({ deviceId, online, supported }) => online && supported && !visibleIds.has(deviceId));
  const computerCount = visibleDevices.length + 1;
  const localOnly = visibleDevices.length === 0 && remainingDevices.length === 0 && lead.computer?.isCurrent !== false;

  const afterVoiceSettles = async (
    action: (stopped?: StoppedTask) => void,
    favoriteScope?: Pick<typeof favorites, 'isCurrent' | 'isDraftCurrent'>,
  ) => {
    if (settlingVoiceRef.current || favoriteScope?.isCurrent() === false) return;
    const voice = voiceRef.current;
    if (!selectedId || !voice || !voiceIsBusy(voice)) {
      action();
      return;
    }
    settlingVoiceRef.current = true;
    const isDraftCurrent = favoriteScope?.isDraftCurrent;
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
      if (favoriteScope?.isCurrent() !== false) action(stopped);
    } finally {
      settlingVoiceRef.current = false;
      settlingDraftScope.current = undefined;
      setSettlingVoice(false);
    }
  };

  const selectMember = (id: string | null) => {
    if (id !== selectedId) void afterVoiceSettles(() => setSelectedId(id));
  };

  const close = () => {
    if (progress) {
      progress.onClose();
      return;
    }
    if (settlingVoiceRef.current) return;
    if (voiceIsBusy(voiceRef.current)) void voiceRef.current?.cancel();
    onClose();
  };

  const createMemberId = () => `${idPrefix}-${++nextId.current}`;
  const createMember = (seed: WorkerTeamMemberSeed): WorkerMemberDraft => ({
    id: createMemberId(),
    values: workerTeamMemberDraft(seed, restoreMember),
  });

  const addMember = (seed: WorkerTeamMemberSeed, customRole = false) => void afterVoiceSettles(() => {
    const latest = latestView.current;
    if (!fitsTeamSize(latest.limits, latest.draft.members.length + 1)) return;
    const member = createMember(seed);
    setTemplateId(null);
    setSelectedId(member.id);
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

  const updateMember = useCallback((id: string, update: SetStateAction<WorkerDraftValues>) => {
    const isCurrent = settlingDraftScope.current;
    onDraftChange((current) => {
      if (isCurrent?.() === false) return current;
      const target = current.members.find(member => member.id === id);
      if (!target) return current;
      const values = typeof update === 'function' ? update(target.values) : update;
      return values === target.values ? current : {
        ...current, members: current.members.map(member => member.id === id ? { ...member, values } : member),
      };
    });
  }, [onDraftChange]);
  const updateSelectedMember = useCallback((update: SetStateAction<WorkerDraftValues>) => {
    if (selectedId === null || settlingDraftScope.current?.() === false) return;
    setTemplateId(null);
    updateMember(selectedId, update);
  }, [selectedId, updateMember]);

  const replaceMemberRole = (id: string, role: string, customRole: boolean) => {
    const values = selected?.member.values;
    if (!values || (values.selectedRole ?? values.customRole) === role) return;
    void afterVoiceSettles(() => {
      setTemplateId(null);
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
    setTemplateId(null);
    onDraftChange((current) => ({
      ...current, members: current.members.filter((member) => member.id !== id),
    }));
  });

  const applyTemplate = (id: string) => void afterVoiceSettles((stopped) => {
    const latest = latestView.current;
    if (id === 'blank') {
      if (latest.favorites.canRestoreDraft && latest.favorites.isDraftCurrent()) {
        latest.favorites.restoreUnsaved(updateStoppedTask(latest.draft.members, stopped), (members) => {
          if (!replaceTeam(members)) return false;
          setTemplateId('blank');
          return true;
        });
      }
      return;
    }
    const template = WORKER_TEAM_TEMPLATES.find((item) => item.id === id);
    if (!template || !fitsTeamSize(latest.limits, template.roles.length)) return;
    const members = template.roles.map((role) => {
      const member = createMember({ kind: 'worker', role, executionDeviceId: null });
      return { ...member, values: { ...member.values, initialTask: '' } };
    });
    setSelectedId(null);
    setTemplateId(template.id);
    latest.favorites.markTemplate(members, updateStoppedTask(latest.draft.members, stopped));
    onDraftChange((current) => ({ ...current, members, pinnedDevices: [] }));
  }, id === 'blank' ? { isCurrent: favorites.isDraftCurrent, isDraftCurrent: favorites.isDraftCurrent } : undefined);

  const replaceTeam = (members: readonly WorkerMemberDraft[]) => {
    const latest = latestView.current;
    if (!latest.open || voiceIsBusy(voiceRef.current) || !fitsTeamSize(latest.limits, members.length)) return false;
    setSelectedId(null);
    setTemplateId(null);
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

  const saveFavorite = () => void afterVoiceSettles((stopped) => {
    void latestView.current.favorites.save(updateStoppedTask(latestView.current.draft.members, stopped));
  }, favorites);

  const requestFavoriteRemoval = (id: string, trigger: HTMLButtonElement) => {
    const favorite = favorites.entries.find((entry) => entry.id === id);
    if (!favorite) return;
    const request = (stopped?: StoppedTask) => {
      const latest = latestView.current;
      const currentFavorites = latest.favorites;
      if (!currentFavorites.isCurrent() || currentFavorites.pending) return;
      if (currentFavorites.hasUnsavedChanges(id, updateStoppedTask(latest.draft.members, stopped))) {
        favoriteRemovalTrigger.current = trigger;
        setFavoriteRemoval({ id, name: favorite.name, revision: favorite.revision, isCurrent: currentFavorites.isCurrent });
      } else {
        void currentFavorites.remove(id, favorite.revision);
      }
    };
    if (favorites.matched?.id === id) void afterVoiceSettles(request, favorites);
    else request();
  };
  const removal = favoriteRemoval?.isCurrent()
    && (confirmingFavoriteRemoval.current || favorites.entries.some(({ id }) => id === favoriteRemoval.id))
    ? favoriteRemoval : null;

  const favoriteSaved = !!favorites.matched && !favorites.modified;
  const favoriteCanSave = favorites.canSave(draft.members);
  const capacityHint = (size: number) => limits && limits.activeCount + size > limits.hardLimit
    ? t('orca.teamView.applyHardLimit', { count: limits.hardLimit }) : undefined;
  const favoriteRows = <TeamFavoriteRows
    favorites={favorites}
    canApply={(size) => !showingProgress && fitsTeamSize(limits, size)}
    capacityHint={existingMembers && !showingProgress ? capacityHint : undefined}
    unavailable={(favorite) => {
      if (favorites.matched?.id === favorite.id) return cards.some((card) => !card.valid);
      const parked = favorites.parkedFavorite(favorite.id);
      const values = parked?.map((member) => member.values) ?? favorite.members.map(restoreWorkerTeamFavoriteMember);
      return values.some((member) => unavailableFavoriteMemberFields(member, devices, companions).length > 0);
    }}
    onApply={(favorite) => void afterVoiceSettles((stopped) => {
      void favorites.apply(favorite, updateStoppedTask(latestView.current.draft.members, stopped), createMemberId, replaceTeam);
    }, favorites)}
    onRestore={(favorite) => void afterVoiceSettles((stopped) => {
      void favorites.apply(favorite, updateStoppedTask(latestView.current.draft.members, stopped), createMemberId, replaceTeam, true);
    }, favorites)}
    onRemove={requestFavoriteRemoval}
    onSaveCurrent={existingMembers ? undefined : saveFavorite}
    saveCurrentDisabled={showingProgress || !!favorites.matched || favorites.pending || settlingVoice || !favoriteCanSave}
  />;
  const templateOptions = [
    ...(favorites.canRestoreDraft ? [{
      value: 'blank', label: t('orca.teamView.favorites.blank'),
      disabled: favorites.pending || !fitsTeamSize(limits, favorites.unsavedSize),
      title: undefined,
    }] : []),
    ...WORKER_TEAM_TEMPLATES.map((template) => ({
      value: template.id, label: t(`orca.teamView.${template.id}`),
      disabled: favorites.pending || !fitsTeamSize(limits, template.roles.length),
      title: existingMembers && !showingProgress ? capacityHint(template.roles.length) : undefined,
    })),
  ];
  const selectedExecutionId = selected?.member.values.executionDeviceId;
  const selectedDevice = selectedExecutionId ? deviceById.get(selectedExecutionId) : undefined;
  const selectedDeviceName = selectedDevice?.name ?? selectedExecutionId ?? localName;
  const selectedDeviceStatus = selectedExecutionId
    ? t(selectedDevice?.online ? 'orca.createWorker.deviceOnline' : 'settings.remote.deviceUnavailable')
    : lead.computer?.isCurrent === false ? t('orca.createWorker.deviceOnline') : localLabel;
  const selectedDeviceSubtitle = !selectedExecutionId && lead.computer?.isCurrent !== false && localName === localLabel
    ? localDescription : `${selectedDeviceName} · ${selectedDeviceStatus}`;

  const memberIssue = (card: TeamMemberCard) => card.favoriteIssues.length
    ? card.favoriteIssues.map((field) => t(`orca.teamView.favorites.fix.${field}`)).join(' ')
    : t('orca.teamView.invalidMember');

  const renderMember = (card: TeamMemberCard) => {
    const { values, id } = card.member;
    const kind = values.pluginEngine || values.modelGroup ? 'acp' : values.agent;
    const name = values.pluginEngine || !values.modelGroup ? card.engineName ?? engineName?.(id) : card.model;
    const followsCompanion = card.followsCompanionModel ??
      (!!values.selectedBotKey && !values.modelSelectionChosen && !values.modelGroup && !values.pluginEngine);
    const effort = values.pluginEngine ? values.pluginEngine.effort : values.effort;
    const model = followsCompanion
      ? t('orca.teamView.companionModel')
      : [
        card.model ?? (values.pluginEngine?.modelId || values.model),
        !values.modelGroup && effort && t(`effortLevels.${effort}`, { defaultValue: effort }),
      ].filter(Boolean).join(' · ');
    const directory = values.executionDeviceId
      ? values.remoteDirMode === 'path' && values.remoteDir
      : values.project.target && 'directory' in values.project.target && values.project.target.directory;
    const branch = !values.executionDeviceId && values.project.worktreeChecked
      ? values.project.sourceBranch.replace(/^refs\/heads\//, '') : '';
    const usesTaskDirectory = values.executionDeviceId ? values.remoteDirMode === 'dialogue'
      : values.project.target && 'dialogue' in values.project.target;
    const project = branch || (directory && pathBasename(directory))
      || t(usesTaskDirectory ? 'orca.teamView.taskDirectory' : 'orca.teamView.followLeadProject');
    const status = (progress?.memberStatus ?? memberStatus)?.get(id);

    return (
      <div key={id} className="group relative min-w-0">
        <button
          type="button"
          data-team-action
          aria-pressed={progress ? undefined : selectedId === id}
          aria-label={card.name || t('orca.teamView.invalidMember')}
          aria-description={followsCompanion ? undefined : orcaTeamEngineName(kind, t('newChat.pluginEngines.genericName'), name)}
          aria-describedby={[status && `${id}-status`, !progress && (!card.valid || card.error) && `${id}-error`].filter(Boolean).join(' ') || undefined}
          disabled={showingProgress}
          className={cn(
            'grid w-full min-w-0 gap-1 rounded-xl border bg-[var(--surface-elevated)] px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
            !progress && selectedId === id
              ? 'border-[var(--focus-ring)] ring-1 ring-[var(--focus-ring)]'
              : 'border-[var(--border-default)] enabled:hover:bg-[var(--surface-hover)]',
          )}
          title={values.initialTask || undefined}
          onClick={() => selectMember(id)}
        >
          <span className="flex min-w-0 items-center gap-1.5 text-13 font-medium">
            <TeamMemberAvatar bot={card.avatar ?? card.companion?.bot} />
            <span title={card.name} className="min-w-0 flex-1 truncate">{card.name}</span>
            {status && <span id={`${id}-status`} className="shrink-0 text-11">{status}</span>}
            {!progress && (!card.valid || card.error) && <TriangleAlert size={13} className="shrink-0 text-[var(--warning-fg)]" aria-hidden />}
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            {followsCompanion ? <Bot size={13} className="shrink-0" aria-hidden /> : (
              <OrcaTeamEngineMark kind={kind} name={name} />
            )}
            <span title={model} className="truncate">{model}</span>
          </span>
          <span className="flex min-w-0 items-center gap-1.5 text-12 text-[var(--text-secondary)]">
            {branch ? <GitBranch size={13} className="shrink-0" aria-hidden /> : <Folder size={13} className="shrink-0" aria-hidden />}
            <span title={branch || directory || project} className={cn('truncate', branch && 'font-mono')}>{project}</span>
          </span>
        </button>
        {!progress && card.notice && <p role="status" className="mt-1 break-words text-12 text-[var(--warning-fg)]">{card.notice}</p>}
        {!progress && (card.error ? <p id={`${id}-error`} role="status" className="mt-1 break-words text-12 text-[var(--warning-fg)]">{card.error}</p>
          : !card.valid && <span id={`${id}-error`} className="sr-only">{memberIssue(card)}</span>)}
        {!progress && (draftMemoryScope || count > 1 || card.favoriteIssues.length > 0) && (
          <Button
            type="button"
            size="sm"
            variant="secondary"
            tone="quiet"
            className="pointer-events-none absolute right-1 top-1 h-8 w-8 px-0 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:opacity-100"
            aria-label={t('orca.teamView.removeMember', { name: card.name })}
            onClick={() => removeMember(card.member.id)}
          >
            <X size={13} aria-hidden />
          </Button>
        )}
      </div>
    );
  };

  const renderDevice = (device: WorkerTeamDevice | null) => {
    const deviceId = device?.deviceId ?? null;
    const name = device?.name ?? localName;
    const existingResidents = existingMembers?.filter(member => member.executionDeviceId === deviceId) ?? [];
    const residents = cards.filter(({ member }) => member.values.executionDeviceId === deviceId);
    const status = !device ? 'online' : !device.online ? 'offline' : device.supported ? 'online' : 'needsUpdate';
    const subtitle = <DeviceStatus status={status} protocol={device?.protocol} description={device ? undefined : localDescription} />;
    const creating = (progress?.activeCreationDeviceIds ?? activeCreationDeviceIds)?.has(deviceId);
    const creationContext = device ? protocolKindLabel(device.protocol, t)
      : t(lead.computer?.isCurrent === false ? 'orca.createWorker.leadComputer' : 'orca.createWorker.thisComputer');
    const canAddHere = canAdd && (!device || (device.online && device.supported));
    return (
      <section
        key={deviceId === null ? 'local' : `remote:${deviceId}`}
        aria-label={name}
        data-creating={creating || undefined}
        className="worker-team-device grid min-w-0 content-start gap-2 rounded-xl border border-[var(--border-default)] p-3"
      >
        <div className="flex min-w-0 items-center gap-2.5 pb-1">
          <span className="worker-team-device-glyph grid size-8 shrink-0 place-items-center rounded-lg border border-transparent bg-[var(--surface-chip)]">
            <PlatformGlyph platform={device ? device.platform ?? null : localPlatform} isMobile={false} />
          </span>
          <div className="min-w-0 flex-1">
            <h3 title={name} className="truncate text-13 font-semibold">{name}</h3>
            {creating ? (
              <span className="flex items-center gap-1 text-12 text-[var(--status-info)]">
                <TeamCreationSpinner size={10} />
                <span className="truncate">{[t('orca.teamProgress.status.creating'), creationContext].filter(Boolean).join(' · ')}</span>
              </span>
            ) : subtitle}
          </div>
          {!progress && residents.length === 0 && existingResidents.length === 0 && device && (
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
        {existingResidents.map(member => (
          <div key={member.id} data-team-action data-existing-team-member
            className="grid min-w-0 gap-1 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated-soft)] px-3 py-2.5 text-[var(--text-secondary)]">
            <span className="flex min-w-0 items-center gap-1.5 text-13 font-medium">
              <TeamMemberAvatar bot={member.avatar} />
              <span title={member.name} className="min-w-0 flex-1 truncate">{member.name}</span>
              <span className="shrink-0 text-11">{t('orca.teamView.alreadyOnTeam')}</span>
            </span>
            {(member.modelId || member.modelLabel) && <ExistingMemberModel member={member} leadDeviceId={existingMemberHostId} />}
            {member.projectLabel && <span className="flex min-w-0 items-center gap-1.5 text-12">
              <Folder size={13} className="shrink-0" aria-hidden />
              <span title={member.projectPath ?? member.projectLabel} className="truncate">{member.projectLabel}</span>
            </span>}
          </div>
        ))}
        {residents.length > 0 || existingResidents.length > 0 ? residents.map(renderMember) : (
          <p className="grid min-h-12 place-items-center text-12 text-[var(--text-secondary)]">{t('orca.teamView.emptyTeam')}</p>
        )}
        {!progress && <TeamAddMember
          name={name}
          portalContainer={dialogContent}
          description={subtitle}
          label={device && !residents.length ? t('orca.teamView.addToComputer', { name }) : t('orca.teamView.addMember')}
          open={canAddHere && addDeviceId === deviceId}
          onOpenChange={(next) => {
            setAutoAddPending(false);
            setAddDeviceId((current) => next ? deviceId : current === deviceId ? undefined : current);
          }}
          disabled={!canAddHere}
          roles={roleChoices}
          companions={availableCompanions.filter((companion) => companion.deviceId === deviceId)}
          roleLabel={roleLabel}
          onAddRole={(role, customRole) => addMember({ kind: 'worker', role, executionDeviceId: deviceId }, customRole)}
          onAddCompanion={(companion) => addMember({ kind: 'companion', companion })}
        />}
      </section>
    );
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal flex items-center justify-center" style={WINDOW_NO_DRAG_STYLE}>
          <Dialog.Content
            ref={setDialogContent}
            className="modal-panel worker-collab-panel relative z-raised flex h-[min(820px,calc(100dvh-32px))] w-[calc(100vw-32px)] max-w-[1360px] flex-col overflow-hidden outline-none"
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
              }
            }}
            onPointerDownOutside={(event) => event.preventDefault()}
            style={WINDOW_NO_DRAG_STYLE}
          >
            <header className="flex min-h-[68px] min-w-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-5 py-3">
              <div className="min-w-0">
                <Dialog.Title className="truncate text-16 font-semibold">{title ?? t('orca.createWorker.enableCollabTitle')}</Dialog.Title>
                {existingMembers ? (
                  <p className="flex items-baseline gap-1 whitespace-nowrap text-12 text-[var(--text-secondary)]">
                    <span className="min-w-0 truncate" title={leadName}>{leadName}</span>
                    <span className="shrink-0 tabular-nums">· {t('orca.teamView.existingCount', { count: existingMembers.length })}</span>
                    <span className="shrink-0 tabular-nums">· {progress?.headingStatus ?? t('orca.teamView.appendCount', { count })}</span>
                  </p>
                ) : progress ? (
                  <p className="flex items-baseline gap-1 text-12 text-[var(--text-secondary)]">
                    <span className="min-w-0 truncate" title={progress.leadTitle}>{progress.leadTitle}</span>
                    <span className="shrink-0 whitespace-nowrap tabular-nums">· {progress.headingStatus}</span>
                  </p>
                ) : (
                  <p className="truncate text-12 text-[var(--text-secondary)]">
                    {count > 0
                      ? `${t('orca.teamView.memberCount', { count })} · ${t('orca.teamView.computerCount', { count: computerCount })}`
                      : `${t('orca.teamView.planner')} · ${t('orca.teamView.emptyTeam')}`}
                  </p>
                )}
                {!existingMembers && !progress && favorites.changed && <p className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.favorites.customized')}</p>}
                {!existingMembers && !progress && favorites.matched && <p className="truncate text-12 text-[var(--text-secondary)]" title={favorites.matched.name}>{favorites.matched.name}</p>}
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
                        aria-pressed={template.value === templateId}
                        disabled={showingProgress || template.disabled}
                        className={cn(
                          'flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left text-13 outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]',
                          template.title && 'pointer-events-none',
                          template.value === templateId ? 'bg-[var(--surface-chip)] font-medium' : 'hover:bg-[var(--surface-hover)]',
                        )}
                        onClick={() => applyTemplate(template.value)}
                      >
                        <Users size={14} className="shrink-0" aria-hidden />
                        <span>{template.label}</span>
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
              {!progress && <div className="grid gap-2 border-b border-[var(--border-default)] px-4 py-2 min-[1080px]:hidden">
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
                  <PopoverContent align="start" collisionPadding={8} className={TEAM_POPOVER_CLASS} onEscapeKeyDown={preventCompositionEscape}>
                    {favoriteRows}
                  </PopoverContent>
                </Popover> : <p className="text-12 text-[var(--text-secondary)]">{
                  favorites.checkingAvailability ? t('ccAgent.common.loading') : t('orca.teamView.favorites.unavailable')
                }</p>)}
              </div>}
              <div className="grid min-h-0 min-w-0 grid-cols-1 grid-rows-[max-content_max-content] overflow-y-auto min-[720px]:grid-cols-[minmax(0,1fr)_minmax(265px,304px)] min-[720px]:grid-rows-[minmax(0,1fr)] min-[720px]:overflow-hidden min-[1080px]:grid-cols-[minmax(0,1fr)_300px]">
                <div
                  data-testid="worker-team-canvas"
                  className="worker-team-canvas min-h-[280px] min-w-0 p-4 min-[720px]:overflow-y-auto min-[1080px]:p-5"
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
                          {lead.agent && <OrcaTeamEngineMark kind={lead.agent} name={lead.engineName} />}
                          <span className="truncate" title={leadSubtitle}>{leadSubtitle}</span>
                        </div>
                      </div>
                    </div>
                    <svg aria-hidden width="2" height="26" className="worker-team-lead-line" data-team-creating={creatingTeam || undefined}>
                      <path d="M1 0v26" />
                    </svg>
                    <section aria-label={t('orca.teamView.members')} data-team-creating={creatingTeam || undefined} className="worker-team-members w-full min-w-0 rounded-xl border border-dashed border-[var(--text-tertiary)] px-4 py-4">
                      <div className="mb-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-12">
                        <h2 className="font-semibold">{t('orca.teamView.members')}</h2>
                        <span className="text-[var(--text-secondary)]">
                          <span>{t('orca.teamView.computerCount', { count: computerCount })}</span> · <span>{t('orca.teamView.memberCount', { count: count + (existingMembers?.length ?? 0) })}</span> · {t('orca.teamView.leadAssignsWork')}
                        </span>
                        {creatingTeam && (
                          <span className="ml-auto flex items-center gap-1 text-[var(--status-info)]">
                            <TeamCreationSpinner size={10} />{t('orca.teamProgress.creatingTeam')}
                          </span>
                        )}
                      </div>
                      <div className="worker-team-device-grid">
                        {renderDevice(null)}
                        {visibleDevices.map(renderDevice)}
                        {!progress && remainingDevices.length > 0 && (
                          <section aria-label={t('orca.teamView.anotherComputer')} className="grid min-w-0 content-start gap-2 rounded-xl border border-dashed border-[var(--text-tertiary)] p-3">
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
                                disabled={!canAdd}
                                onClick={() => onDraftChange((current) => ({
                                  ...current, pinnedDevices: [...new Set([...current.pinnedDevices, device.deviceId])],
                                }))}
                              >
                                <PlatformGlyph platform={device.platform} isMobile={false} size={12} />
                                <span className="min-w-0 flex-1 truncate">{device.name}</span>
                                <span className="size-1.5 shrink-0 rounded-full bg-[var(--status-success)]" aria-hidden />
                              </button>
                            ))}
                          </section>
                        )}
                      </div>
                    </section>
                    {localOnly && <p className="mt-3 flex w-full items-center gap-1.5 px-2 text-12 text-[var(--text-secondary)]">
                      <Monitor size={13} className="shrink-0" aria-hidden />{t('orca.teamView.onlyThisComputer')}
                    </p>}
                  </div>
                </div>
                <aside ref={progressRef} tabIndex={progress ? -1 : undefined}
                  aria-label={t(progress ? 'orca.teamProgress.title' : 'orca.teamView.memberSettings')}
                  className={cn('min-w-0 border-t border-[var(--border-default)] p-4 min-[720px]:overflow-y-auto min-[720px]:border-l min-[720px]:border-t-0',
                    !progress && 'worker-team-settings flex flex-col')}>
                  {progress ? progress.details : <>
                    {selected ? (
                      <>
                        <div className="mb-1 flex min-w-0 items-center gap-2">
                          <TeamMemberAvatar bot={selected.companion?.bot} />
                          {selected.member.values.selectedBotKey ? <h2 className="min-w-0 flex-1 text-14 font-medium [overflow-wrap:anywhere]">{selected.name}</h2> : (
                            <TeamChangeRole
                              name={selected.name}
                              currentRole={selected.member.values.selectedRole}
                              roles={roleChoices}
                              roleLabel={roleLabel}
                              onChoose={(role, customRole) => replaceMemberRole(selected.member.id, role, customRole)}
                            />
                          )}
                          <span className="ml-auto shrink-0 rounded-full border border-[var(--border-default)] px-2 py-0.5 text-11 text-[var(--text-secondary)]">
                            {selected.member.values.selectedBotKey ? t('orca.teamView.companionBadge') : t('orca.createWorker.plainWorker')}
                          </span>
                        </div>
                        <p className="mb-4 truncate text-12 text-[var(--text-secondary)]" title={selectedDeviceName}>
                          {selectedDeviceSubtitle}
                        </p>
                        {selected.favoriteIssues.length > 0 && <p role="status" className="mb-3 text-12 text-[var(--warning-fg)]">{memberIssue(selected)}</p>}
                        {!prepareAllMembers && <Editor key={selected.member.id} member={selected.member} onChange={updateSelectedMember} voiceRef={voiceRef} settlingVoice={settlingVoice} />}
                      </>
                    ) : (
                      <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-2 text-center">
                        <span aria-hidden className="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-[var(--border-default)] text-[var(--text-secondary)]">
                          <Users size={22} />
                        </span>
                        <h2 className="text-14 font-medium">{t('orca.teamView.selectMember')}</h2>
                      </div>
                    )}
                    {prepareAllMembers && cards.map(({ member }) => (
                      <Editor
                        key={member.id}
                        member={member}
                        inactive={member.id !== selectedId}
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
              {progress ? progress.actions : <>
                {(!limits || full || invalidMember || aboveSoftLimit) && (
                  <p role="status" className="mr-auto flex items-center gap-1.5 text-12 text-[var(--warning-fg)]">
                    <TriangleAlert size={14} className="shrink-0" aria-hidden />
                    {!limits ? t('orca.teamView.limitsUnavailable')
                      : invalidMember && total <= limits.hardLimit ? t('orca.teamView.invalidMember')
                        : full ? t('orca.teamView.hardLimit', { count: limits.hardLimit })
                          : t('orca.rolePill.softLimitHint', { count: softLimit })}
                  </p>
                )}
                {submitHint && <span className="mr-auto text-12 text-[var(--text-secondary)]">{submitHint}</span>}
                {!submitHint && limits && !full && !invalidMember && !aboveSoftLimit && (
                  <p className="mr-auto flex items-center gap-1.5 text-12 text-[var(--text-secondary)]">
                    <Clock3 size={13} className="shrink-0" aria-hidden />{t('orca.teamView.waitForLead')}
                  </p>
                )}
                {favorites.failure && <p role="status" className="text-12 text-[var(--warning-fg)]">{
                  favorites.failure === 'limit' ? t('orca.teamView.favorites.limit')
                    : favorites.failure === 'invalid-input' ? t('orca.teamView.favorites.invalid')
                      : favorites.failure === 'conflict' ? t('orca.teamView.favorites.conflict')
                        : t('orca.teamView.favorites.writeFailed')
                }</p>}
                {favorites.readFailure && !favorites.failure && <p role="status" className="text-12 text-[var(--warning-fg)]">
                  {t('orca.teamView.favorites.unavailable')}{import.meta.env.DEV && ` (${favorites.readFailure})`}
                </p>}
                {!existingMembers && favorites.available && count > 0 && <FavoriteStar
                  text
                  saved={favoriteSaved}
                  modified={favorites.modified}
                  name={favorites.matched?.name}
                  disabled={favorites.pending || settlingVoice || (!favoriteSaved && !favoriteCanSave)}
                  onClick={(trigger) => favoriteSaved && favorites.matched
                    ? requestFavoriteRemoval(favorites.matched.id, trigger) : saveFavorite()}
                />}
                <Button size="md" variant="cta" palette="confirmation" disabled={!canSubmit || settlingVoice || favorites.pending} onClick={() => {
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
                  {submitLabel ?? (existingMembers ? t('orca.teamView.appendMembers', { count })
                    : count > 0 ? t('orca.teamView.start', { count }) : t('orca.createWorker.enableCollabSubmit'))}
                </Button>
              </>}
            </footer>
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
      {removal && (
        <ConfirmDialog
          open
          onOpenChange={(next) => { if (!next && !confirmingFavoriteRemoval.current) setFavoriteRemoval(null); }}
          title={t('orca.teamView.favorites.removeNamed', { name: removal.name })}
          description={t('orca.teamView.favorites.removeModifiedWarning')}
          confirmText={t('orca.teamView.favorites.remove')}
          cancelText={t('orca.teamView.favorites.keepFavorite')}
          confirmVariant="destructive"
          loading={favorites.pending}
          restoreFocusTarget={() => favoriteRemovalTrigger.current}
          onConfirm={() => {
            if (confirmingFavoriteRemoval.current) return;
            confirmingFavoriteRemoval.current = true;
            void favorites.remove(removal.id, removal.revision, true).finally(() => {
              confirmingFavoriteRemoval.current = false;
              setFavoriteRemoval((current) => current === removal ? null : current);
            });
          }}
        />
      )}
    </Dialog.Root>
  );
}

function ExistingMemberModel({ member, leadDeviceId }: { member: WorkerTeamExistingMember; leadDeviceId?: string }) {
  const { t } = useTranslation();
  const currentDeviceId = useCurrentAuthDeviceId();
  const host = member.agentDeviceId ?? member.executionDeviceId ?? leadDeviceId;
  const catalogId = host === currentDeviceId ? undefined : modelCatalogKey(host, member.executionDeviceId ? undefined : leadDeviceId);
  const agent = member.agent === 'acp' ? undefined : member.agent;
  const { capabilities } = useAgentCapabilities(member.modelLabel ? null : agent ?? null, catalogId);
  const local = useProviders();
  const remote = useDeviceProviders(member.modelLabel ? undefined : catalogId);
  const providers = catalogId ? [...remote.providers, ...local.providers] : local.providers;
  const modelId = member.modelId;
  const preferred = providers.find(provider => provider.id === member.providerId);
  const catalogName = agent && modelId
    ? (preferred && getModel(preferred, modelId, agent)?.name)
      ?? capabilities?.availableModels?.find(model => model.id === modelId)?.displayName
      ?? providers.map(provider => getModel(provider, modelId, agent)?.name).find(Boolean)
    : undefined;
  const label = [member.modelLabel || catalogName || (modelId && displayNameOfStoredModelId(modelId)),
    member.effort && t(`effortLevels.${member.effort}`, { defaultValue: member.effort })].filter(Boolean).join(' · ');
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-12">
      {member.agent && <OrcaTeamEngineMark kind={member.agent} />}
      <span title={label} className="truncate">{label}</span>
    </span>
  );
}

function TeamMemberAvatar({ bot }: { bot?: BotAvatarProps['bot'] }) {
  return bot
    ? <BotAvatar bot={bot} size="xs" className="h-[18px] w-[18px] shrink-0 text-10" />
    : <SquareTerminal size={15} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />;
}

function DeviceStatus({ status, protocol, description }: {
  status: 'online' | 'offline' | 'needsUpdate';
  protocol?: ProtocolKind;
  description?: string;
}) {
  const { t } = useTranslation();
  const label = description ?? (status === 'online'
    ? [t('orca.createWorker.deviceOnline'), protocolKindLabel(protocol, t)].filter(Boolean).join(' · ')
    : t(status === 'needsUpdate' ? 'orca.createWorker.deviceNeedsUpdate' : 'settings.remote.deviceUnavailable'));
  return (
    <span className="flex min-w-0 items-center gap-1 text-12 text-[var(--text-secondary)]">
      <span aria-hidden className={cn('size-1.5 shrink-0 rounded-full',
        status === 'online' ? 'bg-[var(--status-success)]'
          : status === 'needsUpdate' ? 'bg-[var(--warning-fg)]' : 'bg-[var(--text-tertiary)]')} />
      <span className="truncate">{label}</span>
    </span>
  );
}

interface TeamRoleOptionsProps {
  roles: readonly string[];
  roleLabel: (role: string) => string;
  onChoose: (role: string, customRole: boolean) => void;
  currentRole?: string | null;
}

function TeamRoleOptions({ roles, roleLabel, onChoose, currentRole }: TeamRoleOptionsProps) {
  const [custom, setCustom] = useState(false);
  const [customRole, setCustomRole] = useState('');
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (custom) input.current?.focus();
  }, [custom]);

  return (
    <form onKeyDown={(event) => {
      if (event.key === 'Enter' && isComposing(event.nativeEvent)) event.preventDefault();
    }} onSubmit={(event) => {
      event.preventDefault();
      const name = resolveCustomWorkerRole(customRole, roleLabel);
      if (name) onChoose(name, !roles.includes(name));
    }}>
      <WorkerRoleField
        listedRoles={roles}
        displayName={roleLabel}
        selectedRole={custom ? null : currentRole ?? ''}
        customRole={customRole}
        rolesEditable={false}
        isSubmitting={false}
        roleInputRef={input}
        selectRole={(role) => role === null ? setCustom(true) : onChoose(role, false)}
        removeRole={() => {}}
        onCustomRoleChange={setCustomRole}
      />
    </form>
  );
}

function TeamChangeRole({ name, currentRole, roles, roleLabel, onChoose }: TeamRoleOptionsProps & { name: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button type="button" className="inline-flex min-w-0 items-center gap-1 text-14 font-medium"
          title={name} aria-label={t('orca.teamView.changeRole', { name })}>
          <span className="truncate">{name}</span><ChevronDown size={14} className="shrink-0" aria-hidden />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} className={TEAM_POPOVER_CLASS} aria-label={t('orca.createWorker.roleLabel')} onEscapeKeyDown={preventCompositionEscape}>
        <TeamRoleOptions roles={roles} roleLabel={roleLabel} currentRole={currentRole} onChoose={(role, customRole) => {
          setOpen(false);
          onChoose(role, customRole);
        }} />
      </PopoverContent>
    </Popover>
  );
}

function TeamAddMember({
  label, name, description, roles, roleLabel, companions, open, onOpenChange, disabled, onAddRole, onAddCompanion, portalContainer,
}: {
  label: string;
  name: string;
  description: ReactNode;
  roles: readonly string[];
  roleLabel: (role: string) => string;
  companions: readonly SelectableCompanion[];
  open: boolean;
  onOpenChange: (next: boolean) => void;
  disabled: boolean;
  portalContainer: HTMLElement | null;
  onAddRole: TeamRoleOptionsProps['onChoose'];
  onAddCompanion: (choice: SelectableCompanion) => void;
}) {
  const { t } = useTranslation();
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="secondary"
          className="w-full rounded-lg bg-[var(--surface-chip)] data-[state=open]:[--button-face-border:var(--focus-ring)]"
          data-team-action
          disabled={disabled}
          aria-label={label}
        >
          <Plus size={15} aria-hidden />{t('orca.teamView.addMember')}
        </Button>
      </PopoverTrigger>
      <PopoverContent portalContainer={portalContainer} collisionBoundary={portalContainer ?? undefined}
        align="start" sideOffset={10} collisionPadding={12} className={TEAM_ADD_POPOVER_CLASS}
        aria-label={label} data-team-action onEscapeKeyDown={preventCompositionEscape}>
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
        {companions.length ? (
          <WorkerMemberField eligibleCompanions={companions} selectedCompanion={null} wrapCompanionNames selectCompanion={(companion) => {
            if (!companion) return;
            onOpenChange(false);
            onAddCompanion(companion);
          }} />
        ) : (
          <div className="mb-4">
            <p className="mb-2 text-12 text-[var(--text-secondary)]">{t('orca.createWorker.memberLabel')}</p>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-default)] bg-[var(--surface-chip)] px-3 py-1.5 text-13">
              <Bot size={14} aria-hidden />{t('orca.createWorker.plainWorker')}
            </span>
          </div>
        )}
        <TeamRoleOptions roles={roles} roleLabel={roleLabel} onChoose={(role, customRole) => {
          onOpenChange(false);
          onAddRole(role, customRole);
        }} />
        <p className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.addMemberHint')}</p>
      </PopoverContent>
    </Popover>
  );
}
