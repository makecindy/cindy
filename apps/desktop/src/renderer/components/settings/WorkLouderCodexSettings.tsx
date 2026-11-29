import { ErrorNotice } from '@/components/ui/error-notice';
import { Slider } from '@/components/ui/slider';
import { Button, type ButtonProps } from '@/components/ui/button';
import {
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from 'react';
import {
  ArrowLeft,
  BatteryCharging,
  ChevronRight,
  Keyboard,
  Usb,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { Select } from '@/components/ui/select';
import { SETTINGS_ROW_LABEL_CLASS, SettingsCard, SettingsPageHeader, SettingsPageScope, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { Switch } from '@/components/ui/switch';
import { useCodexMicroGuard } from '@/hooks/useCodexMicroGuard';
import { useWorkLouderCodex } from '@/hooks/useWorkLouderCodex';
import { useSkillhub } from '@/features/skillhub/hooks/useSkillhub';
import { useBotProfiles, type BotProfile } from '@/features/bots/botStore';
import { canBindBotConversation } from '@/features/bots/botNavigation';
import { withoutShadowedBots } from '@/features/bots/companionCloudPresentation';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import {
  CreatorKeyRoleChoice,
  WorkLouderCodexActionSelect,
  WorkLouderCodexBotSelect,
  workLouderLayoutSearchTarget,
} from './WorkLouderCodexActionSelect';
import {
  WorkLouderCodexKeyboardLayout,
  WorkLouderCodexKeycapPicker,
  WorkLouderCodexPartEditor,
  type WorkLouderCodexAgentKey,
  type WorkLouderCodexControlPart,
  type WorkLouderCodexEditableKey,
  type WorkLouderCodexKeyHint,
} from './WorkLouderCodexKeyboardLayout';
import {
  workLouderCodexCommandDescription,
  workLouderCodexCommandName,
} from './workLouderCodexCommandCopy';
import {
  InputDeviceConnectionStatus,
  inputDeviceConnectionTone,
  inputDeviceStatusLabelKey,
  resolveInputDeviceStatusKey,
} from './InputDeviceConnectionStatus';
import {
  WORKLOUDER_CODEX_AGENT_SLOT_COUNT,
  WORKLOUDER_CODEX_AGENT_SOURCES,
  WORKLOUDER_CODEX_ANALOG_DIRECTIONS,
  WORKLOUDER_CODEX_AUTO_DIM_OPTIONS,
  WORKLOUDER_CODEX_COMMAND_SLOTS,
  WORKLOUDER_CODEX_ENCODER_ACTIONS,
  WORKLOUDER_CODEX_ENCODER_MODES,
  WORKLOUDER_CODEX_KEYCAP_ACTIONS,
  WORKLOUDER_CODEX_KEYCAP_IDS,
  WORKLOUDER_CREATOR_PROGRAMMABLE_KEYS,
  canonicalizeWorkLouderCodexKeycapId,
  cloneWorkLouderCodexLayout,
  createWorkLouderCodexDefaultSettings,
  creatorCommandAssignment,
  isCreatorTaskKey,
  isWorkLouderBotKey,
  isWorkLouderCodexBlankKeycap,
  isWorkLouderCreatorProgrammableKey,
  normalizeWorkLouderCreatorTaskKeys,
  workLouderKeyRole,
  workLouderTaskKeysForLayout,
  workLouderLayoutMerges,
  workLouderMergeForKey,
  workLouderAvailableMergeDirections,
  addWorkLouderMerge,
  removeWorkLouderMerge,
  workLouderMicrophoneKeysSeparate,
  isWorkLouderCodexDoubleKeycap,
  isWorkLouderCodexMicrophoneKeycap,
  isWorkLouderCodexVoiceAssignment,
  type WorkLouderKeyRole,
  type WorkLouderMergeDirection,
  type WorkLouderCodexAction,
  type WorkLouderCodexAgentSource,
  type WorkLouderCodexAutoDim,
  type WorkLouderCodexCommandSlot,
  type WorkLouderCodexConnectionStatus,
  type WorkLouderCodexKeycapId,
  type WorkLouderCodexLayout,
  type WorkLouderCreatorProgrammableKey,
  type WorkLouderCodexPreviewInput,
  type WorkLouderCodexPreviewPart,
  type WorkLouderCodexSettingsPatch,
  type WorkLouderCodexState,
  type WorkLouderModel,
} from '../../../shared/workLouderCodex';
import { ResetGroupButton } from '@/components/ui/reset-buttons';

function workLouderCopyKey(model: WorkLouderModel, suffix: string): string {
  return model === 'creator-micro-2'
    ? `settings.shortcuts.workLouderCodex.models.creatorMicro2.${suffix}`
    : `settings.shortcuts.workLouderCodex.${suffix}`;
}

function blankKeycapLegend(
  keycapId: WorkLouderCodexKeycapId,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  return isWorkLouderCodexBlankKeycap(keycapId)
    ? t('settings.shortcuts.workLouderCodex.layout.editor.blank')
    : keycapId;
}

function applyPreviewInput(
  input: WorkLouderCodexPreviewInput,
  setPressedParts: Dispatch<SetStateAction<ReadonlySet<WorkLouderCodexPreviewPart>>>,
  setEncoderTurns: Dispatch<SetStateAction<number>>,
  setAnalogStick: Dispatch<SetStateAction<{ angle: number; distance: number } | null>>,
): void {
  setPressedParts((current) => {
    const next = new Set(current);
    if (input.pressed) next.add(input.part);
    else next.delete(input.part);
    return next;
  });
  if (input.part === 'encoder' && input.turn) {
    const turn = input.turn;
    setEncoderTurns((current) => current + turn);
  }
  if (input.part === 'analog') {
    const distance = input.distance ?? 0;
    setAnalogStick(distance > 0 ? { angle: input.angle ?? 0, distance } : null);
  }
}

interface WorkLouderCodexEntryProps {
  model?: WorkLouderModel;
  state: WorkLouderCodexState | null;
  loading: boolean;
  grouped?: boolean;
  onOpen(): void;
}

export function WorkLouderCodexEntry({
  model = 'codex-micro',
  state,
  loading,
  grouped = false,
  onOpen,
}: WorkLouderCodexEntryProps) {
  const { t } = useTranslation();
  const enabled = state?.settings.deviceEnabled ?? false;
  // 单独出现时自成一张卡片；配件列表里由外层卡片包住
  const row = (
    <SettingsRow
      onClick={onOpen}
      aria-label={t(workLouderCopyKey(model, 'openAria'))}
      lead={
        <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--surface-chip)] text-[var(--text-secondary)]">
          <CodexMicroGlyph />
        </span>
      }
      title={t(workLouderCopyKey(model, 'title'))}
      hint={t(workLouderCopyKey(model, 'entryDescription'))}
      trailing={
        <span className="flex shrink-0 items-center gap-2">
          <ConnectionStatus
            enabled={enabled}
            present={state?.devicePresent ?? null}
            connectionStatus={state?.connectionStatus}
            loading={loading}
            compact
          />
          <ChevronRight size={16} className="text-[var(--text-tertiary)]" aria-hidden="true" />
        </span>
      }
    />
  );
  return grouped ? row : <SettingsCard>{row}</SettingsCard>;
}

export function WorkLouderCodexEntryContainer({
  model = 'codex-micro',
  onOpen,
}: {
  model?: WorkLouderModel;
  onOpen(): void;
}) {
  const { state, loading } = useWorkLouderCodex({ model, watchConnection: true });
  return <WorkLouderCodexEntry model={model} state={state} loading={loading} onOpen={onOpen} />;
}

export function WorkLouderCodexSettings({
  model = 'codex-micro',
  onBack,
}: {
  model?: WorkLouderModel;
  onBack(): void;
}) {
  const { t } = useTranslation();
  const {
    state,
    loading,
    saving,
    error,
    setSettings,
    resetSettings,
    openInputMonitoringSettings,
    reload,
  } = useWorkLouderCodex({ model, watchConnection: true });
  const {
    state: guardState,
    loading: guardLoading,
    saving: guardSaving,
    error: guardError,
    setEnabled: setGuardEnabled,
    recover: recoverGuard,
  } = useCodexMicroGuard();
  const { skills, bootstrapped, refresh: refreshSkills } = useSkillhub();
  const [brightnessDraft, setBrightnessDraft] = useState(100);
  const [editingSlot, setEditingSlot] = useState<
    WorkLouderCodexCommandSlot | WorkLouderCreatorProgrammableKey | null
  >(null);
  const [editingKeycapId, setEditingKeycapId] = useState<WorkLouderCodexKeycapId | null>(null);
  const [editingAction, setEditingAction] = useState<WorkLouderCodexAction | null>(null);
  const [editingSeparateMicrophoneKeys, setEditingSeparateMicrophoneKeys] = useState(false);
  const [keycapQuery, setKeycapQuery] = useState('');
  const [editingPart, setEditingPart] = useState<WorkLouderCodexEditableKey | null>(null);
  const [editingPartRole, setEditingPartRole] = useState<'task' | 'bot' | null>(null);
  const [pressedParts, setPressedParts] = useState<ReadonlySet<WorkLouderCodexPreviewPart>>(
    () => new Set(),
  );
  const [encoderTurns, setEncoderTurns] = useState(0);
  const [analogStick, setAnalogStick] = useState<{ angle: number; distance: number } | null>(null);
  const settings = state?.settings ?? createWorkLouderCodexDefaultSettings(model);
  const profiles = useBotProfiles();
  const companionCloud = useCompanionCloud();
  const availableBots = useMemo(
    () => withoutShadowedBots(profiles, companionCloud).filter(canBindBotConversation),
    [profiles, companionCloud],
  );
  const enabledSkills = useMemo(
    () => skills.filter((skill) => skill.kind === 'skill' && !skill.parseError),
    [skills],
  );
  const isDefault =
    state !== null && workLouderCodexSettingsMatchRestoreDefaults(state.settings, model);
  const isDefaultLayout =
    JSON.stringify(settings.layout) ===
    JSON.stringify(createWorkLouderCodexDefaultSettings(model).layout);

  useEffect(() => {
    if (state) setBrightnessDraft(state.settings.lightingBrightness);
  }, [state?.settings.lightingBrightness]);

  useEffect(() => {
    if (!bootstrapped) void refreshSkills();
  }, [bootstrapped, refreshSkills]);

  useEffect(() => {
    const api = window.electronAPI?.workLouderCodex;
    void api?.setLayoutPreviewActive?.(true, model);
    return () => {
      void api?.setLayoutPreviewActive?.(false, model);
    };
  }, [model]);

  useEffect(() => {
    const unsubscribe = window.electronAPI?.workLouderCodex?.onPreviewInput?.((input) => {
      applyPreviewInput(input, setPressedParts, setEncoderTurns, setAnalogStick);
    });
    return () => unsubscribe?.();
  }, []);

  const commitBrightness = ([brightness]: number[]): void => {
    if (!state || saving || brightness === state.settings.lightingBrightness) return;
    void setSettings({ lightingBrightness: brightness });
  };

  const patchLayout = (update: (layout: WorkLouderCodexLayout) => void): void => {
    const layout = cloneWorkLouderCodexLayout(settings.layout);
    update(layout);
    void setSettings({ layout });
  };

  const layoutMerges = workLouderLayoutMerges(settings.layout);

  const applyCommandKeycap = (
    layout: WorkLouderCodexLayout,
    slot: string,
    keycapId: WorkLouderCodexKeycapId,
  ): void => {
    const current = creatorCommandAssignment(layout, slot as WorkLouderCreatorProgrammableKey);
    layout.slots[slot as WorkLouderCodexCommandSlot] = { ...current, keycapId };
    if (slot === 'ACT10') {
      layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
    }
  };

  /**
   * Every part of the board is configured by clicking it. A command key opens
   * the keycap library; task, buddy, stick and encoder keys open a focused
   * editor of their own. That is why the panel below carries no per-key rows.
   */
  const setCreatorKeyRole = (
    key: WorkLouderCreatorProgrammableKey,
    nextRole: WorkLouderKeyRole,
  ): void => {
    if (nextRole === 'bot') {
      closeKeycapEditor();
      setEditingPart(key);
      setEditingPartRole('bot');
      return;
    }
    const isTask = nextRole === 'task';
    patchLayout((layout) => {
      const selected = new Set(normalizeWorkLouderCreatorTaskKeys(layout.taskKeys));
      if (isTask) selected.add(key);
      else selected.delete(key);
      layout.taskKeys = workLouderTaskKeysForLayout({
        ...layout,
        taskKeys: WORKLOUDER_CREATOR_PROGRAMMABLE_KEYS.filter((item) => selected.has(item)),
      });
      const current = layout.slots[key];
      if (current?.action?.type === 'bot') {
        layout.slots[key] = { ...current, action: null };
        if (key === 'ACT10') {
          layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
        }
      }
    });
    if (isTask) {
      closeKeycapEditor();
      setEditingPart(key);
      setEditingPartRole('task');
      return;
    }
    const assignment = creatorCommandAssignment(settings.layout, key);
    setEditingPart(null);
    setEditingPartRole(null);
    setEditingSlot(key);
    setEditingKeycapId(assignment.keycapId);
    setEditingAction(assignment.action?.type === 'bot' ? null : assignment.action);
    setEditingSeparateMicrophoneKeys(settings.layout.separateMicrophoneKeys);
    setKeycapQuery('');
  };

  const setKeyBotBinding = (
    key: WorkLouderCreatorProgrammableKey,
    botId: string | null,
  ): void => {
    patchLayout((layout) => {
      const selected = new Set(normalizeWorkLouderCreatorTaskKeys(layout.taskKeys));
      selected.delete(key);
      layout.taskKeys = workLouderTaskKeysForLayout({
        ...layout,
        taskKeys: WORKLOUDER_CREATOR_PROGRAMMABLE_KEYS.filter((item) => selected.has(item)),
      });
      const current = creatorCommandAssignment(layout, key);
      layout.slots[key] = {
        ...current,
        action: botId ? { type: 'bot', botId } : null,
      };
      if (key === 'ACT10') {
        layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
      }
    });
  };

  const creatorKeyRoleRow = (
    key: WorkLouderCreatorProgrammableKey,
    role: WorkLouderKeyRole,
  ): ReactNode => (
    <>
      <SettingsRow
        wrap
        flush
        title={t('settings.shortcuts.workLouderCodex.agentKeys.role.label')}
        hint={t('settings.shortcuts.workLouderCodex.agentKeys.role.description')}
        trailing={
          <CreatorKeyRoleChoice
            role={role}
            disabled={!state}
            taskLabel={t('settings.shortcuts.workLouderCodex.agentKeys.role.task')}
            actionLabel={t('settings.shortcuts.workLouderCodex.agentKeys.role.action')}
            botLabel={t('settings.shortcuts.workLouderCodex.agentKeys.role.bot')}
            ariaLabel={t('settings.shortcuts.workLouderCodex.agentKeys.role.label')}
            onChange={(next) => setCreatorKeyRole(key, next)}
          />
        }
      />
      {role === 'task' ? (
        <p className="text-12 leading-[1.45] text-[var(--text-secondary)] pb-3">
          {t('settings.shortcuts.workLouderCodex.agentKeys.taskHint')}
        </p>
      ) : null}
    </>
  );

  const editingProgrammableActionKey =
    editingSlot !== null && isWorkLouderCreatorProgrammableKey(editingSlot);
  const editingProgrammablePartKey =
    editingPart !== null && isWorkLouderCreatorProgrammableKey(editingPart);
  const activeEditingPartRole: 'task' | 'bot' =
    editingPartRole ??
    (editingPart && isCreatorTaskKey(settings.layout, editingPart) ? 'task' : 'bot');
  const editingTaskIndex =
    editingProgrammablePartKey &&
    activeEditingPartRole === 'task' &&
    isWorkLouderCreatorProgrammableKey(editingPart)
      ? normalizeWorkLouderCreatorTaskKeys(settings.layout.taskKeys).indexOf(editingPart)
      : -1;
  const editingBotId =
    editingProgrammablePartKey && isWorkLouderCreatorProgrammableKey(editingPart)
      ? (() => {
          const action = creatorCommandAssignment(settings.layout, editingPart).action;
          return action?.type === 'bot' ? action.botId : null;
        })()
      : null;

  const openPartEditor = (key: WorkLouderCodexEditableKey): void => {
    if (isWorkLouderCreatorProgrammableKey(key)) {
      const role = workLouderKeyRole(settings.layout, key);
      if (role === 'task' || role === 'bot') {
        setEditingSlot(null);
        setEditingPart(key);
        setEditingPartRole(role);
        return;
      }
      const assignment = creatorCommandAssignment(settings.layout, key);
      setEditingPart(null);
      setEditingPartRole(null);
      setEditingSlot(key);
      setEditingKeycapId(assignment.keycapId);
      setEditingAction(assignment.action);
      setEditingSeparateMicrophoneKeys(settings.layout.separateMicrophoneKeys);
      setKeycapQuery('');
      return;
    }
    if (key.startsWith('ACT')) {
      const slot = key as WorkLouderCodexCommandSlot;
      setEditingPart(null);
      setEditingPartRole(null);
      setEditingSlot(slot);
      setEditingKeycapId(settings.layout.slots[slot].keycapId);
      setEditingAction(settings.layout.slots[slot].action);
      setEditingSeparateMicrophoneKeys(settings.layout.separateMicrophoneKeys);
      setKeycapQuery('');
      return;
    }
    // A task key is only its own thing under "custom"; otherwise all six follow
    // the shared rule and there is nothing per-key to edit.
    if (key.startsWith('AG') && settings.agentSource !== 'custom') return;
    setEditingPartRole(null);
    setEditingPart(key);
  };

  const closeKeycapEditor = (): void => {
    setEditingSlot(null);
    setEditingKeycapId(null);
    setEditingAction(null);
    setEditingSeparateMicrophoneKeys(false);
    setKeycapQuery('');
  };

  const saveKeycapEditor = (): void => {
    if (!editingSlot || !editingKeycapId) return;
    const slot = editingSlot;
    patchLayout((layout) => {
      const merged = workLouderMergeForKey(workLouderLayoutMerges(layout), slot)?.origin === slot;
      let keycapId = canonicalizeWorkLouderCodexKeycapId(editingKeycapId);
      if (keycapId !== 'MIC' && merged !== isWorkLouderCodexDoubleKeycap(keycapId)) {
        keycapId = merged ? 'EMPT5' : 'EMPT1';
      }
      const action = editingAction;
      applyCommandKeycap(layout, slot, keycapId);
      layout.slots[slot as WorkLouderCodexCommandSlot] = {
        ...creatorCommandAssignment(layout, slot as WorkLouderCreatorProgrammableKey),
        keycapId,
        action,
      };
      if (slot === 'ACT10') {
        layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
      }
      layout.taskKeys = workLouderTaskKeysForLayout(layout);
    });
    closeKeycapEditor();
  };

  const mergeEditingKey = (
    origin: WorkLouderCreatorProgrammableKey,
    direction: WorkLouderMergeDirection,
  ): void => {
    const keepBot = editingPart === origin && editingPartRole === 'bot';
    const previousAction = creatorCommandAssignment(settings.layout, origin).action;
    patchLayout((layout) => {
      layout.merges = addWorkLouderMerge(workLouderLayoutMerges(layout), origin, direction);
      layout.separateMicrophoneKeys = workLouderMicrophoneKeysSeparate(layout.merges);
      const assignment = creatorCommandAssignment(layout, origin);
      const nextKeycap = isWorkLouderCodexMicrophoneKeycap(assignment.keycapId)
        ? 'MIC'
        : isWorkLouderCodexDoubleKeycap(assignment.keycapId)
          ? assignment.keycapId
          : 'EMPT5';
      layout.slots[origin] = { ...assignment, keycapId: nextKeycap };
      if (origin === 'ACT10') {
        layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
      }
      layout.taskKeys = workLouderTaskKeysForLayout(layout);
    });
    if (keepBot) {
      setEditingPart(origin);
      setEditingPartRole('bot');
      return;
    }
    setEditingPart(null);
    setEditingPartRole(null);
    setEditingSlot(origin);
    setEditingKeycapId(
      isWorkLouderCodexMicrophoneKeycap(creatorCommandAssignment(settings.layout, origin).keycapId)
        ? 'MIC'
        : 'EMPT5',
    );
    setEditingAction(previousAction);
    setKeycapQuery('');
  };

  const splitEditingKey = (key: WorkLouderCreatorProgrammableKey): void => {
    const keepBot = editingPart === key && editingPartRole === 'bot';
    const previous = creatorCommandAssignment(settings.layout, key);
    const wasMic = isWorkLouderCodexMicrophoneKeycap(previous.keycapId);
    patchLayout((layout) => {
      layout.merges = removeWorkLouderMerge(workLouderLayoutMerges(layout), key);
      layout.separateMicrophoneKeys = workLouderMicrophoneKeysSeparate(layout.merges);
      const assignment = creatorCommandAssignment(layout, key);
      if (isWorkLouderCodexDoubleKeycap(assignment.keycapId) && !wasMic) {
        layout.slots[key] = { ...assignment, keycapId: 'EMPT1' };
      }
      if (key === 'ACT10') {
        layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
      }
      layout.taskKeys = workLouderTaskKeysForLayout(layout);
    });
    if (keepBot) {
      setEditingPart(key);
      setEditingPartRole('bot');
      return;
    }
    setEditingPart(null);
    setEditingPartRole(null);
    setEditingSlot(key);
    setEditingKeycapId(wasMic ? 'MIC' : 'EMPT1');
    setEditingAction(previous.action);
  };

  const hintFor = (key: WorkLouderCodexEditableKey): WorkLouderCodexKeyHint | null => {
    if (isWorkLouderCreatorProgrammableKey(key) && isCreatorTaskKey(settings.layout, key)) {
      const index = normalizeWorkLouderCreatorTaskKeys(settings.layout.taskKeys).indexOf(key);
      const slot = state?.agentSlots[index];
      const custom = settings.agentSource === 'custom';
      return {
        legend: key,
        name: custom
          ? index >= 0 && index < settings.customAgentKeys.length
            ? (actionLabel(settings.customAgentKeys[index] ?? null, t, state, availableBots) ??
              t('settings.shortcuts.workLouderCodex.agentKeys.newTask'))
            : slot?.title || t('settings.shortcuts.workLouderCodex.agentKeys.newTask')
          : slot?.title || t('settings.shortcuts.workLouderCodex.agentKeys.newTask'),
        description: custom
          ? t('settings.shortcuts.workLouderCodex.agentKeys.customDescription')
          : t(
              `settings.shortcuts.workLouderCodex.agentKeys.source.options.${settings.agentSource}`,
            ),
      };
    }
    if (isWorkLouderBotKey(settings.layout, key)) {
      const assignment = creatorCommandAssignment(
        settings.layout,
        key as WorkLouderCreatorProgrammableKey,
      );
      return {
        legend: key,
        name:
          actionLabel(assignment.action, t, state, availableBots) ??
          t('settings.shortcuts.workLouderCodex.actions.botUnavailable'),
        description: t('settings.shortcuts.workLouderCodex.agentKeys.role.bot'),
      };
    }
    if (key === 'analog') {
      return {
        legend: t('settings.shortcuts.workLouderCodex.layout.keyboard.analogStick'),
        name: t('settings.shortcuts.workLouderCodex.analog.description'),
      };
    }
    if (key === 'encoder') {
      return {
        legend: t('settings.shortcuts.workLouderCodex.layout.keyboard.encoder'),
        name: t(
          `settings.shortcuts.workLouderCodex.encoder.mode.options.${settings.layout.encoderMode}`,
        ),
        description: t('settings.shortcuts.workLouderCodex.encoder.mode.description'),
      };
    }
    const assignment = isWorkLouderCreatorProgrammableKey(key)
      ? creatorCommandAssignment(settings.layout, key)
      : settings.layout.slots[key as WorkLouderCodexCommandSlot];
    const action =
      assignment.action ?? WORKLOUDER_CODEX_KEYCAP_ACTIONS[assignment.keycapId] ?? null;
    if (isWorkLouderCodexVoiceAssignment(assignment)) {
      return {
        legend: assignment.keycapId,
        name: t('settings.shortcuts.workLouderCodex.actions.voice'),
        description: t('settings.shortcuts.workLouderCodex.microphone.separate.description'),
      };
    }
    if (action) {
      return {
        legend: blankKeycapLegend(assignment.keycapId, t),
        name:
          actionLabel(action, t, state, availableBots) ??
          t('settings.shortcuts.workLouderCodex.commandKeys.builtIn'),
        description:
          action.type === 'command'
            ? workLouderCodexCommandDescription(t, action.commandId)
            : undefined,
      };
    }
    return {
      legend: blankKeycapLegend(assignment.keycapId, t),
      name: t('settings.shortcuts.workLouderCodex.commandKeys.unmapped'),
    };
  };

  return (
    <SettingsPageScope>
      <div className="flex flex-col gap-6">
        <SettingsPageHeader
          title={t(workLouderCopyKey(model, 'title'))}
          onBack={onBack}
          backLabel={t('settings.shortcuts.workLouderCodex.back')}
          action={
            <ResetGroupButton
              data-settings-search-action="Restore the device page or layout defaults"
              label={t('settings.shortcuts.reset')}
              disabled={!state || saving || isDefault}
              onClick={() => void resetSettings()}
            />
          }
        />
        <div className="flex flex-col gap-3.5">

          <SettingsCard>
            <SettingsRow
              wrap
              title={t('settings.shortcuts.workLouderCodex.connection.toggle.label')}
              hint={
                <span className="flex flex-col gap-2">
                  <span>
                    {settings.deviceEnabled
                      ? connectionDescription(t, model, state)
                      : presenceDescription(t, model)}
                  </span>
                  {((settings.deviceEnabled && state?.connectionStatus === 'connected') ||
                    state?.devicePresent === true) &&
                    state?.device.deviceType && (
                      <div className="flex flex-wrap gap-2 pt-1">
                        <DeviceChip icon={<Keyboard size={12} />}>
                          {state.device.deviceType === 'creator-micro-2'
                            ? 'Creator Micro 2'
                            : 'Codex Micro'}
                        </DeviceChip>
                        {state.device.isUsbConnection && (
                          <DeviceChip icon={<Usb size={12} />}>USB</DeviceChip>
                        )}
                        {state.device.batteryPercentage !== null && (
                          <DeviceChip
                            icon={state.device.isCharging ? <BatteryCharging size={12} /> : undefined}
                          >
                            {state.device.batteryPercentage}%
                          </DeviceChip>
                        )}
                        {state.device.firmwareVersion && (
                          <DeviceChip>
                            {t('settings.shortcuts.workLouderCodex.device.firmware', {
                              version: state.device.firmwareVersion,
                            })}
                          </DeviceChip>
                        )}
                      </div>
                    )}
                </span>
              }
              trailing={
                <div className="flex items-center gap-2">
                  <Switch
                    checked={settings.deviceEnabled}
                    disabled={!state || saving}
                    onCheckedChange={(checked) => void setSettings({ deviceEnabled: checked })}
                    aria-label={t(workLouderCopyKey(model, 'connection.toggle.aria'))}
                  />
                  <ConnectionStatus
                    enabled={settings.deviceEnabled}
                    present={state?.devicePresent ?? null}
                    connectionStatus={state?.connectionStatus}
                    loading={loading}
                  />
                </div>
              }
            />
          </SettingsCard>

          <SettingsCard
            id={workLouderLayoutSearchTarget}
            className="flex flex-col gap-3 p-4"
          >
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-1">
                <h3 className={SETTINGS_ROW_LABEL_CLASS}>
                  {t('settings.shortcuts.workLouderCodex.layout.keyboard.title')}
                </h3>
                <p className="text-12 leading-[1.45] text-[var(--text-secondary)]">
                  {t('settings.shortcuts.workLouderCodex.layout.keyboard.description')}
                </p>
              </div>
              <ResetGroupButton
                data-settings-search-action="Restore the device page or layout defaults"
                label={t('settings.shortcuts.workLouderCodex.layout.reset.button')}
                tip={t('settings.shortcuts.workLouderCodex.layout.reset.description')}
                disabled={!state || saving || isDefaultLayout}
                onClick={() =>
                  void setSettings({
                    layout: cloneWorkLouderCodexLayout(
                      createWorkLouderCodexDefaultSettings(model).layout,
                    ),
                  })
                }
              />
            </div>
            <div className="flex justify-center">
              <WorkLouderCodexKeyboardLayout
                layout={settings.layout}
                agentSlots={state?.agentSlots ?? []}
                disabled={!state || saving}
                model={model}
                labels={{
                  analogStick: t('settings.shortcuts.workLouderCodex.layout.keyboard.analogStick'),
                  encoder: t('settings.shortcuts.workLouderCodex.layout.keyboard.encoder'),
                  indicator: t('settings.shortcuts.workLouderCodex.layout.keyboard.indicator'),
                }}
                hintFor={hintFor}
                canEdit={(key) =>
                  key === 'analog' ||
                  key === 'encoder' ||
                  key === 'ACT10_ACT11' ||
                  isWorkLouderCreatorProgrammableKey(key)
                }
                onEditKeycap={openPartEditor}
                pressedParts={pressedParts}
                encoderTurns={encoderTurns}
                analogStick={analogStick}
              />
            </div>
          </SettingsCard>

          {/* Task keys follow one shared assignment rule. Picking "custom" is what
              makes them individually clickable. */}
          <SettingsSection title={t('settings.shortcuts.workLouderCodex.agentKeys.title')}>
            <SettingsCard>
              <SettingsRow
                wrap
                title={t('settings.shortcuts.workLouderCodex.agentKeys.source.label')}
                hint={t(
                  `settings.shortcuts.workLouderCodex.agentKeys.source.descriptions.${settings.agentSource}`,
                )}
                trailing={
                  <Select data-settings-search-action="Choose how device task keys are assigned"
                    width="sm"
                    value={settings.agentSource}
                    disabled={!state || saving}
                    label={t('settings.shortcuts.workLouderCodex.agentKeys.source.label')}
                    onValueChange={(value) =>
                      void setSettings({ agentSource: value as WorkLouderCodexAgentSource })
                    }
                    options={WORKLOUDER_CODEX_AGENT_SOURCES.map((source) => ({
                      value: source,
                      label: t(`settings.shortcuts.workLouderCodex.agentKeys.source.options.${source}`),
                    }))}
                  />
                }
              />
              <SettingsRow
                wrap
                title={t('settings.shortcuts.workLouderCodex.agentKeys.singleTap.label')}
                hint={t('settings.shortcuts.workLouderCodex.agentKeys.singleTap.description')}
                trailing={
                  <Switch
                    checked={settings.singleTapAgentKeys}
                    disabled={!state || saving}
                    onCheckedChange={(checked) => void setSettings({ singleTapAgentKeys: checked })}
                    aria-label={t('settings.shortcuts.workLouderCodex.agentKeys.singleTap.aria')}
                  />
                }
              />
            </SettingsCard>
          </SettingsSection>

          <WorkLouderCodexKeycapPicker
            open={editingSlot !== null}
            slot={editingSlot}
            double={Boolean(
              editingSlot && workLouderMergeForKey(layoutMerges, editingSlot)?.origin === editingSlot,
            )}
            selectedKeycapId={editingKeycapId}
            query={keycapQuery}
            onQueryChange={setKeycapQuery}
            onOpenChange={(open) => {
              if (!open) closeKeycapEditor();
            }}
            onSelect={setEditingKeycapId}
            onCancel={closeKeycapEditor}
            onSave={saveKeycapEditor}
            header={
              editingProgrammableActionKey &&
              editingSlot &&
              isWorkLouderCreatorProgrammableKey(editingSlot)
                ? creatorKeyRoleRow(editingSlot, 'action')
                : undefined
            }
            copy={{
              title: t(
                editingProgrammableActionKey
                  ? 'settings.shortcuts.workLouderCodex.layout.editor.keyTitle'
                  : 'settings.shortcuts.workLouderCodex.layout.editor.title',
              ),
              description: t(
                editingProgrammableActionKey
                  ? 'settings.shortcuts.workLouderCodex.layout.editor.keyDescription'
                  : 'settings.shortcuts.workLouderCodex.layout.editor.description',
              ),
              searchPlaceholder: t(
                'settings.shortcuts.workLouderCodex.layout.editor.searchPlaceholder',
              ),
              close: t('settings.shortcuts.workLouderCodex.layout.editor.close'),
              cancel: t('settings.shortcuts.workLouderCodex.layout.editor.cancel'),
              save: t('settings.shortcuts.workLouderCodex.layout.editor.save'),
              blank: t('settings.shortcuts.workLouderCodex.layout.editor.blank'),
            }}
          >
            <div className="flex flex-col">
              <SettingsRow
                wrap
                flush
                title={t('settings.shortcuts.workLouderCodex.layout.editor.assignedShortcut')}
                hint={t('settings.shortcuts.workLouderCodex.commandKeys.builtInDescription')}
                trailing={
                  <WorkLouderCodexActionSelect
                    action={editingAction}
                    state={state}
                    skills={enabledSkills}
                    disabled={!state || saving || !editingSlot}
                    allowVoice
                    availableBots={availableBots}
                    emptyLabel={t('settings.shortcuts.workLouderCodex.commandKeys.builtIn')}
                    onChange={setEditingAction}
                  />
                }
              />
              {editingSlot && isWorkLouderCreatorProgrammableKey(editingSlot) && (
                <>
                  <KeyMergeControls
                    origin={editingSlot}
                    merges={layoutMerges}
                    disabled={!state || saving}
                    onMerge={(direction) => mergeEditingKey(editingSlot, direction)}
                    onSplit={() => splitEditingKey(editingSlot)}
                  />
                </>
              )}
            </div>
          </WorkLouderCodexKeycapPicker>

          {/* Task and buddy keys share the concise key editor without the keycap library. */}
          <WorkLouderCodexPartEditor
            open={Boolean(
              editingPart &&
              (editingPart.startsWith('AG') || isWorkLouderCreatorProgrammableKey(editingPart)),
            )}
            onOpenChange={(open) => {
              if (!open) {
                setEditingPart(null);
                setEditingPartRole(null);
              }
            }}
            onConfirm={() => {
              if (
                activeEditingPartRole === 'task' &&
                editingPart &&
                isWorkLouderCreatorProgrammableKey(editingPart)
              ) {
                patchLayout((layout) => {
                  const selected = new Set(normalizeWorkLouderCreatorTaskKeys(layout.taskKeys));
                  selected.add(editingPart);
                  layout.taskKeys = workLouderTaskKeysForLayout({
                    ...layout,
                    taskKeys: WORKLOUDER_CREATOR_PROGRAMMABLE_KEYS.filter((item) => selected.has(item)),
                  });
                });
              }
            }}
            title={t('settings.shortcuts.workLouderCodex.layout.editor.keyTitle')}
            description={t('settings.shortcuts.workLouderCodex.layout.editor.keyDescription')}
            closeLabel={t('settings.shortcuts.workLouderCodex.layout.editor.done')}
          >
            {editingPart &&
              (editingPart.startsWith('AG') || isWorkLouderCreatorProgrammableKey(editingPart)) && (
                <div className="flex flex-col">
                  {editingProgrammablePartKey &&
                    isWorkLouderCreatorProgrammableKey(editingPart) &&
                    creatorKeyRoleRow(editingPart, activeEditingPartRole)}
                  {editingProgrammablePartKey &&
                    activeEditingPartRole === 'bot' &&
                    isWorkLouderCreatorProgrammableKey(editingPart) && (
                      <SettingsRow
                        wrap
                        flush
                        title={t('settings.shortcuts.workLouderCodex.actions.openBot')}
                        hint={t('settings.shortcuts.workLouderCodex.actions.openBotDescription')}
                        trailing={
                          <WorkLouderCodexBotSelect
                            botId={editingBotId}
                            availableBots={availableBots}
                            disabled={!state || saving}
                            onChange={(botId) => setKeyBotBinding(editingPart, botId)}
                          />
                        }
                      />
                    )}
                  {isWorkLouderCreatorProgrammableKey(editingPart) && (
                    <KeyMergeControls
                      origin={editingPart}
                      merges={layoutMerges}
                      disabled={!state || saving}
                      onMerge={(direction) => mergeEditingKey(editingPart, direction)}
                      onSplit={() => splitEditingKey(editingPart)}
                    />
                  )}
                  {activeEditingPartRole === 'task' &&
                    settings.agentSource === 'custom' &&
                    editingTaskIndex >= 0 &&
                    editingTaskIndex < WORKLOUDER_CODEX_AGENT_SLOT_COUNT && (
                      <SettingsRow
                        wrap
                        flush
                        title={t('settings.shortcuts.workLouderCodex.agentKeys.source.options.custom')}
                        hint={t(
                          'settings.shortcuts.workLouderCodex.agentKeys.customDescription',
                        )}
                        trailing={
                          <WorkLouderCodexActionSelect
                            action={settings.customAgentKeys[editingTaskIndex] ?? null}
                            state={state}
                            skills={enabledSkills}
                            disabled={!state || saving}
                            emptyLabel={t('settings.shortcuts.workLouderCodex.agentKeys.newTask')}
                            allowTasks
                            allowKeycaps
                            availableBots={availableBots}
                            onChange={(action) => {
                              if (
                                editingTaskIndex < 0 ||
                                editingTaskIndex >= settings.customAgentKeys.length
                              ) {
                                return;
                              }
                              const customAgentKeys = settings.customAgentKeys.map((item) =>
                                item ? { ...item } : null,
                              );
                              customAgentKeys[editingTaskIndex] = action;
                              void setSettings({ customAgentKeys });
                            }}
                          />
                        }
                      />
                    )}
                </div>
              )}
          </WorkLouderCodexPartEditor>

          <WorkLouderCodexPartEditor
            open={editingPart === 'analog'}
            onOpenChange={(open) => {
              if (!open) setEditingPart(null);
            }}
            title={t('settings.shortcuts.workLouderCodex.analog.title')}
            description={t('settings.shortcuts.workLouderCodex.analog.description')}
            closeLabel={t('settings.shortcuts.workLouderCodex.layout.editor.done')}
          >
            <div className="flex flex-col">
              {WORKLOUDER_CODEX_ANALOG_DIRECTIONS.map((direction, index) => (
                <SettingsRow
                  key={direction}
                  wrap
                  flush
                  title={t(`settings.shortcuts.workLouderCodex.analog.directions.${direction}`)}
                  hint={t('settings.shortcuts.workLouderCodex.analog.description')}
                  trailing={
                    <WorkLouderCodexActionSelect
                      action={settings.layout.analogStick[direction]}
                      state={state}
                      skills={enabledSkills}
                      disabled={!state || saving}
                      emptyLabel={t('settings.shortcuts.workLouderCodex.actions.none')}
                      onChange={(action) =>
                        patchLayout((layout) => {
                          layout.analogStick[direction] = action;
                        })
                      }
                    />
                  }
                />
              ))}
            </div>
          </WorkLouderCodexPartEditor>

          <WorkLouderCodexPartEditor
            open={editingPart === 'encoder'}
            onOpenChange={(open) => {
              if (!open) setEditingPart(null);
            }}
            title={t('settings.shortcuts.workLouderCodex.encoder.title')}
            description={t('settings.shortcuts.workLouderCodex.encoder.mode.description')}
            closeLabel={t('settings.shortcuts.workLouderCodex.layout.editor.done')}
          >
            <div className="flex flex-col">
              <SettingsRow
                wrap
                flush
                title={t('settings.shortcuts.workLouderCodex.encoder.mode.label')}
                hint={t('settings.shortcuts.workLouderCodex.encoder.mode.description')}
                trailing={
                  <Select data-settings-search-action="Choose the device encoder mode"
                    width="sm"
                    value={settings.layout.encoderMode}
                    disabled={!state || saving}
                    label={t('settings.shortcuts.workLouderCodex.encoder.mode.label')}
                    onValueChange={(value) =>
                      patchLayout((layout) => {
                        layout.encoderMode = value as WorkLouderCodexLayout['encoderMode'];
                      })
                    }
                    options={WORKLOUDER_CODEX_ENCODER_MODES.map((mode) => ({
                      value: mode,
                      label: t(`settings.shortcuts.workLouderCodex.encoder.mode.options.${mode}`),
                    }))}
                  />
                }
              />
              {settings.layout.encoderMode === 'custom' &&
                WORKLOUDER_CODEX_ENCODER_ACTIONS.map((gesture) => (
                  <SettingsRow
                    key={gesture}
                    wrap
                    flush
                    title={t(`settings.shortcuts.workLouderCodex.encoder.gestures.${gesture}`)}
                    hint={t('settings.shortcuts.workLouderCodex.encoder.customDescription')}
                    trailing={
                      <WorkLouderCodexActionSelect
                        action={settings.layout.encoder[gesture]}
                        state={state}
                        skills={enabledSkills}
                        disabled={!state || saving}
                        emptyLabel={t('settings.shortcuts.workLouderCodex.actions.none')}
                        onChange={(action) =>
                          patchLayout((layout) => {
                            layout.encoder[gesture] = action;
                          })
                        }
                      />
                    }
                  />
                ))}
            </div>
          </WorkLouderCodexPartEditor>

          {error && (
            <ErrorNotice
              message={t(workLouderCopyKey(model, `errors.${error}`))}
              actions={
                error === 'load' && (
                  <Button size="sm" compact onClick={() => void reload()}>
                    {t('settings.shortcuts.workLouderCodex.retry')}
                  </Button>
                )
              }
            />
          )}

          {state?.device.inputMonitoringPermission === 'denied' && (
            <SettingsSection title={t('settings.shortcuts.workLouderCodex.device.title')}>
              <SettingsCard>
                <SettingsRow
                  wrap
                  title={t('settings.shortcuts.workLouderCodex.device.inputMonitoring.label')}
                  hint={t(
                    `settings.shortcuts.workLouderCodex.device.inputMonitoring.${state?.device.inputMonitoringPermission ?? 'unknown'}`,
                  )}
                  trailing={
                    <Button
                      variant="secondary"
                      size="md"
                      compact
                      type="button"
                      onClick={() => void openInputMonitoringSettings()}
                    >
                      {t('settings.shortcuts.workLouderCodex.device.inputMonitoring.open')}
                    </Button>
                  }
                />
              </SettingsCard>
            </SettingsSection>
          )}

          <SettingsSection title={t('settings.shortcuts.workLouderCodex.lighting.title')}>
            <SettingsCard>
              <SettingsRow
                wrap
                title={t('settings.shortcuts.workLouderCodex.lighting.brightness.label')}
                hint={t('settings.shortcuts.workLouderCodex.lighting.brightness.description')}
                trailing={
                  <div className="flex min-w-[220px] items-center gap-3">
                    <Slider
                      min={0}
                      max={100}
                      step={10}
                      value={[brightnessDraft]}
                      disabled={!state || saving}
                      onValueChange={([brightness]) => setBrightnessDraft(brightness)}
                      onValueCommit={commitBrightness}
                      className="flex-1"
                      aria-label={t('settings.shortcuts.workLouderCodex.lighting.brightness.aria')}
                    />
                    <span className="w-10 text-right text-12 tabular-nums text-[var(--text-secondary)]">
                      {brightnessDraft}%
                    </span>
                  </div>
                }
              />
              <SettingsRow
                wrap
                title={t('settings.shortcuts.workLouderCodex.lighting.autoDim.label')}
                hint={t('settings.shortcuts.workLouderCodex.lighting.autoDim.description')}
                trailing={
                  <Select data-settings-search-action="Choose when device lighting dims automatically"
                    width="sm"
                    value={settings.lightingAutoDim}
                    disabled={!state || saving}
                    label={t('settings.shortcuts.workLouderCodex.lighting.autoDim.aria')}
                    onValueChange={(value) =>
                      void setSettings({ lightingAutoDim: value as WorkLouderCodexAutoDim })
                    }
                    options={WORKLOUDER_CODEX_AUTO_DIM_OPTIONS.map((option) => ({
                      value: option,
                      label: t(`settings.shortcuts.workLouderCodex.lighting.autoDim.options.${option}`),
                    }))}
                  />
                }
              />
            </SettingsCard>
          </SettingsSection>

          {/* Both keyboards share the same Codex service and machine-local guard. */}
          <SettingsSection title={t('settings.shortcuts.workLouderCodex.codexGuard.title')}>
            <SettingsCard>
              <SettingsRow
                wrap
                title={t('settings.shortcuts.workLouderCodex.codexGuard.label')}
                hint={t(
                  `settings.shortcuts.workLouderCodex.codexGuard.descriptions.${guardDescriptionKey(
                    guardState?.status,
                    guardError,
                  )}`,
                )}
                trailing={
                  <div className="flex items-center justify-end gap-2">
                    {guardState?.enabled &&
                      guardState.restartRequired &&
                      !guardError &&
                      (guardState.status === 'protecting' || guardState.status === 'intercepted') && (
                        <span className="text-12 text-[var(--text-secondary)]">
                          {t('settings.shortcuts.workLouderCodex.codexGuard.restartRequired')}
                        </span>
                      )}
                    {guardState?.status === 'recovery-required' ? (
                      <SettingsSecondaryButton
                        loading={guardSaving}
                        disabled={guardSaving}
                        onClick={() => void recoverGuard()}
                      >
                        {t('settings.shortcuts.workLouderCodex.codexGuard.recover')}
                      </SettingsSecondaryButton>
                    ) : (
                      <Switch
                        checked={guardState?.enabled ?? false}
                        disabled={
                          guardLoading ||
                          guardSaving ||
                          !guardState ||
                          !guardState.supported ||
                          guardState.status === 'paused'
                        }
                        onCheckedChange={(checked) => void setGuardEnabled(checked)}
                        aria-label={t('settings.shortcuts.workLouderCodex.codexGuard.aria')}
                      />
                    )}
                  </div>
                }
              />
            </SettingsCard>
          </SettingsSection>
        </div>
      </div>
    </SettingsPageScope>
  );
}

function KeyMergeControls({
  origin,
  merges,
  disabled,
  onMerge,
  onSplit,
}: {
  origin: WorkLouderCreatorProgrammableKey;
  merges: ReturnType<typeof workLouderLayoutMerges>;
  disabled: boolean;
  onMerge(direction: WorkLouderMergeDirection): void;
  onSplit(): void;
}) {
  const { t } = useTranslation();
  const current = workLouderMergeForKey(merges, origin);
  if (current?.origin === origin) {
    return (
      <SettingsRow
        wrap
        flush
        title={t('settings.shortcuts.workLouderCodex.layout.merge.split')}
        hint={t('settings.shortcuts.workLouderCodex.layout.merge.splitDescription')}
        trailing={
          <Button
            variant="secondary"
            size="md"
            compact
            type="button"
            disabled={disabled}
            onClick={onSplit}
            className="shrink-0"
          >
            {t('settings.shortcuts.workLouderCodex.layout.merge.split')}
          </Button>
        }
      />
    );
  }
  const directions = workLouderAvailableMergeDirections(merges, origin);
  if (directions.length === 0) return null;
  return (
    <>
      {directions.map((direction) => (
        <SettingsRow
          wrap
          flush
          key={direction}
          title={t(`settings.shortcuts.workLouderCodex.layout.merge.${direction}`)}
          hint={t(`settings.shortcuts.workLouderCodex.layout.merge.${direction}Description`)}
          trailing={
            <Button
              variant="secondary"
              size="md"
              compact
              type="button"
              disabled={disabled}
              onClick={() => onMerge(direction)}
            >
              {t(`settings.shortcuts.workLouderCodex.layout.merge.${direction}`)}
            </Button>
          }
        />
      ))}
    </>
  );
}

function SettingsSecondaryButton({ children, ...props }: Omit<ButtonProps, 'className' | 'type'>) {
  return (
    <Button variant="secondary" size="md" compact {...props} type="button" className="shrink-0">
      {children}
    </Button>
  );
}

function DeviceChip({ icon, children }: { icon?: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)] px-2 py-1 text-11 text-[var(--text-secondary)]">
      {icon}
      {children}
    </span>
  );
}

function ConnectionStatus({
  enabled,
  present = null,
  connectionStatus = null,
  loading,
  compact = false,
}: {
  enabled: boolean;
  present?: boolean | null;
  connectionStatus?: WorkLouderCodexConnectionStatus | null;
  loading: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  const key = resolveInputDeviceStatusKey({
    enabled,
    present,
    connectionStatus,
    loading,
  });
  return (
    <InputDeviceConnectionStatus
      label={t(
        `settings.shortcuts.workLouderCodex.connection.status.${inputDeviceStatusLabelKey(key)}`,
      )}
      tone={inputDeviceConnectionTone({ status: key, present })}
      compact={compact}
    />
  );
}

/**
 * Icon for the Codex Micro entry row: the device's own silhouette rather than a
 * generic keyboard. Round controls in the top corners, six task keys, a row of
 * command keys, and the double-width microphone — the same shape as the board
 * on the detail page, reduced to what still reads at 20px.
 *
 * Drawn as SVG so the 4.5-unit keys stay crisp, and in `currentColor` so it
 * picks up the chip's text colour in both themes.
 */
function CodexMicroGlyph() {
  // Four columns of 4.5 with 1 between them, inset half a unit.
  const track = [0.5, 6, 11.5, 17];
  return (
    <svg width={20} height={20} viewBox="0 0 22 22" fill="none" aria-hidden="true">
      {/* Row 1 — encoder, two task keys, analog stick. */}
      <circle cx={2.75} cy={2.75} r={2.25} fill="currentColor" opacity={0.55} />
      <rect x={6} y={0.5} width={4.5} height={4.5} rx={1} fill="currentColor" opacity={0.95} />
      <rect x={11.5} y={0.5} width={4.5} height={4.5} rx={1} fill="currentColor" opacity={0.95} />
      <circle cx={19.25} cy={2.75} r={2.25} fill="currentColor" opacity={0.55} />

      {/* Row 2 — the remaining four task keys, the brightest caps on the board. */}
      {track.map((x) => (
        <rect
          key={`task-${x}`}
          x={x}
          y={6}
          width={4.5}
          height={4.5}
          rx={1}
          fill="currentColor"
          opacity={0.95}
        />
      ))}

      {/* Row 3 — the four command keys. */}
      {track.map((x) => (
        <rect
          key={`command-${x}`}
          x={x}
          y={11.5}
          width={4.5}
          height={4.5}
          rx={1}
          fill="currentColor"
          opacity={0.45}
        />
      ))}

      {/* Row 4 — status lights, the double-width microphone key, Codex. */}
      <circle cx={2.75} cy={19.25} r={1} fill="currentColor" opacity={0.45} />
      <rect x={6} y={17} width={10} height={4.5} rx={1} fill="currentColor" opacity={0.45} />
      <rect x={17} y={17} width={4.5} height={4.5} rx={1} fill="currentColor" opacity={0.45} />
    </svg>
  );
}

function guardDescriptionKey(
  status: import('../../../shared/codexMicroGuard').CodexMicroGuardStatus | undefined,
  requestFailed: boolean,
): string {
  if (requestFailed) return 'error';
  switch (status) {
    case 'paused':
      return 'paused';
    case 'unsupported':
      return 'unsupported';
    case 'protecting':
    case 'intercepted':
      return 'disabled';
    case 'recovery-required':
      return 'recovery-required';
    case 'error':
      return 'error';
    case 'disabled':
    case undefined:
      return 'disabled';
  }
}

function connectionDescription(
  t: ReturnType<typeof useTranslation>['t'],
  model: WorkLouderModel,
  state: WorkLouderCodexState | null,
): string {
  const key = state?.connectionReason ?? state?.connectionStatus ?? 'connecting';
  return t(workLouderCopyKey(model, `connection.descriptions.${key}`));
}

function presenceDescription(
  t: ReturnType<typeof useTranslation>['t'],
  model: WorkLouderModel,
): string {
  return t(workLouderCopyKey(model, 'connection.descriptions.disabled'));
}

function workLouderCodexSettingsMatchRestoreDefaults(
  settings: WorkLouderCodexState['settings'],
  model: WorkLouderModel = 'codex-micro',
): boolean {
  const defaults = createWorkLouderCodexDefaultSettings(model);
  return (
    JSON.stringify({ ...settings, deviceEnabled: false }) ===
    JSON.stringify({ ...defaults, deviceEnabled: false })
  );
}

/**
 * Human-readable name for whatever a key is bound to, for the hover tooltip.
 * Returns null when the binding has no name worth showing on its own.
 */
function actionLabel(
  action: WorkLouderCodexAction | null,
  t: ReturnType<typeof useTranslation>['t'],
  state: WorkLouderCodexState | null,
  availableBots: readonly BotProfile[],
): string | null {
  if (!action) return null;
  switch (action.type) {
    case 'command':
      return workLouderCodexCommandName(t, action.commandId);
    case 'voice':
      return t('settings.shortcuts.workLouderCodex.actions.voice');
    case 'skill':
      return action.name;
    case 'keycap':
      return action.keycapId;
    case 'composer-text':
      return action.text;
    case 'external-url':
      return action.url;
    case 'bot':
      return availableBots.find((bot) => bot.id === action.botId)?.name
        ?? t('settings.shortcuts.workLouderCodex.actions.botUnavailable');
    case 'task':
      return (
        state?.taskOptions.find((task) => task.id === action.sessionId)?.title ?? action.sessionId
      );
  }
}

export type { WorkLouderCodexSettingsPatch };
