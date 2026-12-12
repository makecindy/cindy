import * as Dialog from '@radix-ui/react-dialog';
import { Bot, ChevronDown, Laptop, Monitor, MousePointer2, Plus, TriangleAlert, Users, X } from 'lucide-react';
import { useCallback, useEffect, useId, useRef, useState, type ComponentType, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { useTranslation } from 'react-i18next';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Select } from '@/components/ui/select';
import { BotAvatar } from '@/features/bots/BotAvatar';
import { cn } from '@/lib/utils';
import { WorkerMemberField, WorkerRoleField, type SelectableCompanion } from './WorkerFormFields';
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
  type WorkerTeamDevice,
  type WorkerTeamDraft,
  type WorkerTeamLimits,
  type WorkerTeamMemberSeed,
} from './workerTeamDraft';

type TemplateId = (typeof WORKER_TEAM_TEMPLATES)[number]['id'];
type StoppedTask = { id: string; initialTask: string };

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
  lead: { name: string; modelLabel?: string };
  draft: WorkerTeamDraft;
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
  Editor: ComponentType<WorkerTeamEditorProps>;
  favoritesContext?: WorkerTeamFavoritesContext;
  onSubmit: (members: readonly WorkerMemberDraft[], displayNames: readonly string[]) => void;
  title?: string;
  submitLabel?: string;
  submitHint?: string;
  headerControls?: (afterVoice: (action: () => void) => void) => ReactNode;
  prepareAllMembers?: boolean;
}

interface TeamMemberCard {
  member: WorkerMemberDraft;
  name: string;
  model?: string;
  companion: SelectableCompanion | null;
  favoriteIssues: readonly FavoriteMemberField[];
  valid: boolean;
  error?: string;
  notice?: string;
}

export function WorkerTeamView({
  open, onClose, lead, draft, draftMemoryScope = null, onDraftChange, devices, roles, companions, limits,
  restoreMember, changeRole, validateMember, memberError, memberNotice, modelLabel, Editor, favoritesContext, onSubmit, title, headerControls,
  prepareAllMembers = false, submitLabel, submitHint,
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
  const settlingVoiceRef = useRef(false);
  const settlingDraftScope = useRef<(() => boolean) | undefined>(undefined);
  const voiceRef = useRef<WorkerTeamTaskVoice>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!open) {
      setSelectedId(null);
      setFavoritesMenuOpen(false);
      setFavoriteRemoval(null);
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
  const favorites = useWorkerTeamFavorites({
    open,
    memoryScope: draftMemoryScope,
    context: favoritesContext,
    members: draft.members,
    updateMembers: (update) => onDraftChange((current) => {
      const members = update(current.members);
      return members === current.members ? current : { ...current, members };
    }),
    setupName: (members) => members.map(memberName).join(' + '),
    validateMember: ({ id, values }) => validateMember(values, id),
    memberAvailable: ({ values }) => unavailableFavoriteMemberFields(values, devices, companions).length === 0,
    deviceAvailable: (deviceId) => {
      const device = deviceById.get(deviceId);
      return device?.online === true && device.supported;
    },
  });
  const cards: TeamMemberCard[] = draft.members.map((member, index) => {
    const { values } = member;
    const companion = values.selectedBotKey ? companionByKey.get(values.selectedBotKey) ?? null : null;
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
    const repeated = !values.selectedBotKey && names.filter((label, i) => label === name && !draft.members[i].values.selectedBotKey).length > 1;
    const number = repeated
      ? names.slice(0, index + 1).filter((label, i) => label === name && !draft.members[i].values.selectedBotKey).length
      : null;
    return {
      member,
      name: number === null ? name : `${name} ${number}`,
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
  const selectedCompanionKeys = new Set(draft.members.map(({ values }) => values.selectedBotKey));
  const availableCompanions = companions.filter((companion) => {
    if (selectedCompanionKeys.has(companion.key) || !companion.supported) return false;
    if (companion.kind === 'local') return true;
    const device = deviceById.get(companion.deviceId);
    return device?.online === true && device.supported && device.supportsCompanionWorker === true;
  });

  const localName = t('orca.createWorker.thisComputer');
  const usedDeviceIds = new Set(draft.members.map(({ values }) => values.executionDeviceId));
  const visibleIds = new Set([...usedDeviceIds, ...draft.pinnedDevices]);
  const unavailableDevices: WorkerTeamDevice[] = [...visibleIds]
    .filter((deviceId): deviceId is string => deviceId !== null && !deviceById.has(deviceId))
    .map((deviceId) => ({
      deviceId, name: t('orca.rolePill.unknownDevice'), platform: null, supported: false, online: false,
    }));
  const hasRemoteDevices = devices.length > 0 || unavailableDevices.length > 0;
  const visibleDevices = [...devices.filter(({ deviceId }) => visibleIds.has(deviceId)), ...unavailableDevices];
  const remainingDevices = devices.filter(({ deviceId }) => !visibleIds.has(deviceId));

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
  const updateSelectedMember = (update: SetStateAction<WorkerDraftValues>) => {
    if (selectedId === null || settlingDraftScope.current?.() === false) return;
    setTemplateId(null);
    updateMember(selectedId, update);
  };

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
      if (latest.favorites.isCurrent()) {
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
  }, id === 'blank' ? favorites : undefined);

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

  const favoriteRows = <TeamFavoriteRows
    favorites={favorites}
    canApply={(size) => fitsTeamSize(limits, size)}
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
  />;
  const templateOptions = [
    ...(favorites.available ? [{
      value: 'blank', label: t('orca.teamView.favorites.blank'),
      disabled: favorites.pending || !fitsTeamSize(limits, favorites.unsavedSize),
    }] : []),
    ...WORKER_TEAM_TEMPLATES.map((template) => ({
      value: template.id, label: t(`orca.teamView.${template.id}`),
      disabled: favorites.pending || !fitsTeamSize(limits, template.roles.length),
    })),
  ];

  const memberIssue = (card: TeamMemberCard) => card.favoriteIssues.length
    ? card.favoriteIssues.map((field) => t(`orca.teamView.favorites.fix.${field}`)).join(' ')
    : t('orca.teamView.invalidMember');

  const renderMember = (card: TeamMemberCard) => (
    <div key={card.member.id} className="group relative min-w-0" data-team-action>
      <button
        type="button"
        aria-pressed={selectedId === card.member.id}
        aria-label={card.name || t('orca.teamView.invalidMember')}
        aria-describedby={card.valid && !card.error ? undefined : `${card.member.id}-error`}
        className={cn(
          'grid w-full gap-1 rounded-lg border p-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
          selectedId === card.member.id
            ? 'border-[var(--text-primary)] bg-[var(--surface-chip)]'
            : 'border-[var(--border-default)] bg-[var(--surface-elevated)] hover:bg-[var(--surface-hover)]',
        )}
        title={card.member.values.initialTask || undefined}
        onClick={() => selectMember(card.member.id)}
      >
        <span className="flex min-w-0 items-center gap-1.5 pr-8 text-13 font-medium">
          <TeamMemberAvatar companion={card.companion} />
          <span title={card.companion ? card.name : undefined} className={cn('min-w-0', card.companion ? '[overflow-wrap:anywhere]' : 'truncate')}>{card.name}</span>
          {(!card.valid || card.error) && <TriangleAlert size={13} className="shrink-0 text-[var(--warning-fg)]" aria-hidden />}
        </span>
        {card.model && <span className="truncate text-11 text-[var(--text-secondary)]">{card.model}</span>}
        {card.member.values.initialTask.trim() && (
          <span className="text-11 text-[var(--text-secondary)]">{t('orca.teamView.startsImmediately')}</span>
        )}
      </button>
      {card.notice && <p role="status" className="mt-1 break-words text-12 text-[var(--warning-fg)]">{card.notice}</p>}
      {card.error ? <p id={`${card.member.id}-error`} role="status" className="mt-1 break-words text-12 text-[var(--warning-fg)]">{card.error}</p>
        : !card.valid && <span id={`${card.member.id}-error`} className="sr-only">{memberIssue(card)}</span>}
      {(draftMemoryScope || count > 1 || card.favoriteIssues.length > 0) && (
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

  const renderAddMember = (deviceId: string | null, emptyDeviceName?: string) => (
    <TeamAddMember
      label={emptyDeviceName ? t('orca.teamView.addToComputer', { name: emptyDeviceName }) : t('orca.teamView.addMember')}
      roles={roleChoices}
      companions={availableCompanions}
      roleLabel={roleLabel}
      empty={!!emptyDeviceName}
      onAddRole={(role, customRole) => addMember({ kind: 'worker', role, executionDeviceId: deviceId }, customRole)}
      onAddCompanion={(companion) => addMember({ kind: 'companion', companion })}
    />
  );

  const renderDevice = (device: WorkerTeamDevice | null) => {
    const deviceId = device?.deviceId ?? null;
    const residents = cards.filter(({ member }) => member.values.executionDeviceId === deviceId);
    const empty = residents.length === 0;
    const status = device?.online ? (device.supported ? 'online' : 'needsUpdate') : 'offline';
    return (
      <section
        key={deviceId === null ? 'local' : `remote:${deviceId}`}
        aria-label={device?.name ?? localName}
        className={cn('grid min-w-0 content-start gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface)] p-2', empty && 'border-dashed')}
      >
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Monitor size={14} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />
          <span className="min-w-0 flex-1 truncate text-13 font-medium" title={device?.name ?? localName}>{device?.name ?? localName}</span>
          {device && <DeviceStatus status={status} />}
          {empty && device && (
            <Button
              size="sm"
              variant="secondary"
              tone="quiet"
              className="h-8 w-8 px-0"
              aria-label={t('orca.teamView.removeComputer', { name: device.name })}
              data-team-action
              onClick={() => onDraftChange((current) => ({
                ...current, pinnedDevices: current.pinnedDevices.filter((id) => id !== device.deviceId),
              }))}
            >
              <X size={13} aria-hidden />
            </Button>
          )}
        </div>
        {residents.map(renderMember)}
        {canAdd && (!device || (device.online && device.supported)) && renderAddMember(deviceId, empty ? device?.name : undefined)}
      </section>
    );
  };

  return (
    <Dialog.Root open={open} onOpenChange={(next) => { if (!next) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal flex items-center justify-center" style={WINDOW_NO_DRAG_STYLE}>
          <Dialog.Content
            className="modal-panel relative z-raised flex h-[min(720px,calc(100dvh-32px))] w-[calc(100vw-32px)] max-w-[1240px] flex-col overflow-hidden outline-none"
            aria-describedby={undefined}
            onOpenAutoFocus={() => {
              openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              if (openerRef.current?.isConnected) openerRef.current.focus({ preventScroll: true });
            }}
            onEscapeKeyDown={(event) => {
              if (settlingVoiceRef.current || voiceIsBusy(voiceRef.current) || isComposing(event)) event.preventDefault();
            }}
            onPointerDownOutside={(event) => event.preventDefault()}
            style={WINDOW_NO_DRAG_STYLE}
          >
            <header className="flex min-w-0 items-center justify-between gap-3 border-b border-[var(--border-default)] px-4 py-3">
              <div className="min-w-0">
                <Dialog.Title className="truncate text-16 font-medium">{title ?? t('orca.createWorker.enableCollabTitle')}</Dialog.Title>
                {favorites.changed && <p className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.favorites.customized')}</p>}
                {favorites.matched && <p className="truncate text-12 text-[var(--text-secondary)]" title={favorites.matched.name}>{favorites.matched.name}</p>}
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
            <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)] grid-rows-[auto_minmax(0,1fr)] min-[1080px]:grid-cols-[170px_minmax(0,1fr)] min-[1080px]:grid-rows-[minmax(0,1fr)]">
              <nav aria-label={t(favorites.enabled ? 'orca.teamView.favorites.navigation' : 'orca.teamView.templates')} className="hidden min-h-0 min-w-0 overflow-y-auto border-r border-[var(--border-default)] p-3 min-[1080px]:block">
                {favorites.enabled && favoriteRows}
                <h2 className="mb-2 mt-4 px-1 text-12 font-medium text-[var(--text-secondary)]">{t('orca.teamView.templates')}</h2>
                <div className="grid gap-1">
                  {templateOptions.map((template) => (
                    <button
                      key={template.value}
                      type="button"
                      aria-pressed={template.value === templateId}
                      disabled={template.disabled}
                      className={cn(
                        'flex min-w-0 items-center gap-2 rounded-lg px-2 py-2 text-left text-13 outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)] disabled:text-[var(--text-disabled)]',
                        template.value === templateId ? 'bg-[var(--surface-chip)] font-medium' : 'hover:bg-[var(--surface-hover)]',
                      )}
                      onClick={() => applyTemplate(template.value)}
                    >
                      <Users size={14} className="shrink-0" aria-hidden />
                      <span>{template.label}</span>
                    </button>
                  ))}
                </div>
              </nav>
              <div className="grid gap-2 border-b border-[var(--border-default)] px-4 py-2 min-[1080px]:hidden">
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
                </Popover> : <p className="text-12 text-[var(--text-secondary)]">{t('orca.teamView.favorites.unavailable')}</p>)}
              </div>
              <div className="grid min-h-0 min-w-0 grid-cols-1 grid-rows-[max-content_max-content] overflow-y-auto min-[720px]:grid-cols-[minmax(0,1fr)_minmax(265px,304px)] min-[720px]:grid-rows-[minmax(0,1fr)] min-[720px]:overflow-hidden min-[1080px]:grid-cols-[minmax(0,1fr)_340px]">
                <div
                  data-testid="worker-team-canvas"
                  className="min-h-[280px] min-w-0 bg-[var(--surface)] p-4 min-[720px]:overflow-y-auto"
                  onClick={(event) => {
                    if (event.target instanceof Element && !event.target.closest('[data-team-action]')) selectMember(null);
                  }}
                >
                  <div className="mx-auto grid max-w-[740px] justify-items-center">
                    <div className="flex max-w-full items-center gap-2 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2">
                      <Laptop size={16} className="shrink-0" aria-hidden />
                      <div className="min-w-0">
                        <div className="truncate text-14 font-medium" title={lead.name}>{t('orca.teamView.lead', { name: lead.name })}</div>
                        {lead.modelLabel && <div className="truncate text-12 text-[var(--text-secondary)]">{lead.modelLabel}</div>}
                      </div>
                    </div>
                    <div aria-hidden className="h-5 w-px bg-[var(--text-tertiary)]" />
                    <section aria-label={t('orca.teamView.members')} className="w-full min-w-0 rounded-xl border border-dashed border-[var(--text-tertiary)] p-3">
                      <div className="mb-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-12">
                        <h2 className="font-medium">{t('orca.teamView.members')}</h2>
                        <span className="text-[var(--text-secondary)]">{t('orca.teamView.memberCount', { count })}</span>
                        {hasRemoteDevices && <span className="text-[var(--text-secondary)]">{t('orca.teamView.computerCount', { count: usedDeviceIds.size })}</span>}
                      </div>
                      {hasRemoteDevices ? (
                        <div className="grid min-w-0 grid-cols-1 items-start gap-2 min-[870px]:grid-cols-2 min-[1180px]:grid-cols-3">
                          {renderDevice(null)}
                          {visibleDevices.map(renderDevice)}
                          {remainingDevices.length > 0 && (
                            <div className="grid min-w-0 gap-2 rounded-xl border border-dashed border-[var(--border-default)] p-2">
                              <h3 className="text-12 font-medium">{t('orca.teamView.anotherComputer')}</h3>
                              <div className="flex flex-wrap gap-1">
                                {remainingDevices.map((device) => (
                                  <button
                                    key={device.deviceId}
                                    type="button"
                                    data-team-action
                                    className="inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-full border border-[var(--border-default)] px-2 py-1 text-left text-12 hover:bg-[var(--surface-hover)] disabled:text-[var(--text-disabled)]"
                                    title={device.name}
                                    disabled={!canAdd || !device.online || !device.supported}
                                    onClick={() => onDraftChange((current) => ({
                                      ...current, pinnedDevices: [...new Set([...current.pinnedDevices, device.deviceId])],
                                    }))}
                                  >
                                    <span className="truncate">{device.name}</span>
                                    <DeviceStatus status={device.online ? (device.supported ? 'online' : 'needsUpdate') : 'offline'} />
                                  </button>
                                ))}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="grid min-w-0 grid-cols-1 items-start gap-2 min-[870px]:grid-cols-2 min-[1180px]:grid-cols-3">
                          {cards.map(renderMember)}
                          {canAdd && renderAddMember(null)}
                        </div>
                      )}
                    </section>
                  </div>
                </div>
                <aside aria-label={t('orca.teamView.memberSettings')} className="min-w-0 border-t border-[var(--border-default)] p-4 min-[720px]:overflow-y-auto min-[720px]:border-l min-[720px]:border-t-0">
                  {selected ? (
                    <>
                      <div className="mb-4 flex min-w-0 items-center gap-2">
                        <TeamMemberAvatar companion={selected.companion} />
                        {selected.member.values.selectedBotKey ? <h2 className="min-w-0 flex-1 text-14 font-medium [overflow-wrap:anywhere]">{selected.name}</h2> : (
                          <TeamChangeRole
                            name={selected.name}
                            currentRole={selected.member.values.selectedRole}
                            roles={roleChoices}
                            roleLabel={roleLabel}
                            onChoose={(role, customRole) => replaceMemberRole(selected.member.id, role, customRole)}
                          />
                        )}
                        {(draftMemoryScope || count > 1 || selected.favoriteIssues.length > 0) && <Button
                          size="sm"
                          variant="secondary"
                          tone="quiet"
                          className="ml-auto w-7 px-0"
                          aria-label={t('orca.teamView.removeMember', { name: selected.name })}
                          onClick={() => removeMember(selected.member.id)}
                        ><X size={14} aria-hidden /></Button>}
                      </div>
                      {selected.favoriteIssues.length > 0 && <p role="status" className="mb-3 text-12 text-[var(--warning-fg)]">{memberIssue(selected)}</p>}
                      {!prepareAllMembers && <Editor key={selected.member.id} member={selected.member} onChange={updateSelectedMember} voiceRef={voiceRef} settlingVoice={settlingVoice} />}
                    </>
                  ) : (
                    <div className="flex h-full min-h-[120px] flex-col items-center justify-center gap-2 text-center">
                      <span aria-hidden className="flex h-12 w-12 items-center justify-center rounded-full border border-dashed border-[var(--border-default)] text-[var(--text-secondary)]">
                        <MousePointer2 size={22} />
                      </span>
                      <h2 className="text-14 font-medium">{t('orca.teamView.selectMember')}</h2>
                      <p className="max-w-[230px] text-12 text-[var(--text-secondary)]">{t('orca.teamView.selectMemberHint')}</p>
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
                </aside>
              </div>
            </div>
            <footer className="flex flex-wrap items-center justify-end gap-3 border-t border-[var(--border-default)] px-4 py-3">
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
              {favorites.failure && <p role="status" className="text-12 text-[var(--warning-fg)]">{
                favorites.failure === 'limit' ? t('orca.teamView.favorites.limit')
                  : favorites.failure === 'invalid-input' ? t('orca.teamView.favorites.invalid')
                    : favorites.failure === 'conflict' ? t('orca.teamView.favorites.conflict')
                      : t('orca.teamView.favorites.writeFailed')
              }</p>}
              {favorites.readFailure && !favorites.failure && <p role="status" className="text-12 text-[var(--warning-fg)]">
                {t('orca.teamView.favorites.unavailable')}{import.meta.env.DEV && ` (${favorites.readFailure})`}
              </p>}
              {favorites.available && count > 0 && <FavoriteStar
                text
                saved={!!favorites.matched && !favorites.modified}
                modified={favorites.modified}
                name={favorites.matched?.name}
                disabled={favorites.pending || settlingVoice || ((!favorites.matched || favorites.modified) && !favorites.canSave(draft.members))}
                onClick={(trigger) => favorites.matched && !favorites.modified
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
                {submitLabel ?? t('orca.teamView.start', { count })}
              </Button>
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

function TeamMemberAvatar({ companion }: { companion: SelectableCompanion | null }) {
  return companion
    ? <BotAvatar bot={companion.bot} size="xs" className="h-[18px] w-[18px] shrink-0 text-10" />
    : <Bot size={15} className="shrink-0 text-[var(--text-secondary)]" aria-hidden />;
}

function DeviceStatus({ status }: { status: 'online' | 'offline' | 'needsUpdate' }) {
  const { t } = useTranslation();
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 text-11', status === 'online' ? 'text-[var(--text-secondary)]' : 'text-[var(--warning-fg)]')}>
      {status === 'online' && <span aria-hidden className="h-1.5 w-1.5 rounded-full bg-[var(--status-success)]" />}
      {status === 'online' ? t('orca.createWorker.deviceOnline')
        : status === 'needsUpdate' ? t('orca.createWorker.deviceNeedsUpdate')
          : t('settings.remote.deviceUnavailable')}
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
        <button type="button" className="inline-flex min-w-0 items-center gap-1 text-14 font-medium" aria-label={t('orca.teamView.changeRole', { name })}>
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
  label, roles, roleLabel, companions, empty, onAddRole, onAddCompanion,
}: {
  label: string;
  roles: readonly string[];
  roleLabel: (role: string) => string;
  companions: readonly SelectableCompanion[];
  empty: boolean;
  onAddRole: TeamRoleOptionsProps['onChoose'];
  onAddCompanion: (choice: SelectableCompanion) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-team-action
          className={cn('flex w-full items-center justify-center gap-1.5 rounded-lg border border-dashed border-[var(--border-default)] p-2 text-12 text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]', empty && 'min-h-12')}
        >
          <Plus size={14} aria-hidden />{label}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" collisionPadding={8} className={TEAM_POPOVER_CLASS} aria-label={label} data-team-action onEscapeKeyDown={preventCompositionEscape}>
        <WorkerMemberField eligibleCompanions={companions} selectedCompanion={null} wrapCompanionNames selectCompanion={(companion) => {
          if (!companion) return;
          setOpen(false);
          onAddCompanion(companion);
        }} />
        <TeamRoleOptions roles={roles} roleLabel={roleLabel} onChoose={(role, customRole) => {
          setOpen(false);
          onAddRole(role, customRole);
        }} />
      </PopoverContent>
    </Popover>
  );
}
