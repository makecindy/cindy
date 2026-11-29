import { ErrorNotice } from '@/components/ui/error-notice';
import { Slider } from '@/components/ui/slider';
import { Button, type ButtonProps } from '@/components/ui/button';
import {
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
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
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useCodexMicroGuard } from '@/hooks/useCodexMicroGuard';
import { useWorkLouderCodex } from '@/hooks/useWorkLouderCodex';
import { useSkillhub } from '@/features/skillhub/hooks/useSkillhub';
import {
  ensureBotProfilesLoaded,
  useBotProfiles,
  useBotProfilesLoadState,
} from '@/features/bots/botStore';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { readHiddenRemoteBotKeys } from '@/features/bots/teammatesSectionPrefs';
import { useRemoteBotsMirror } from '@/features/bots/useRemoteBots';
import { revokedDevicesStore } from '@/features/device-link/revokedDevicesStore';
import { useDeviceLinkDeviceList } from '@/features/device-link/useDeviceLinkDeviceList';
import {
  CreatorKeyRoleChoice,
  WorkLouderCodexActionSelect,
  WorkLouderCodexBotSelect,
  buildWorkLouderBotCatalog,
  captureWorkLouderBotOrderSnapshot,
  resolveWorkLouderBotBinding,
  workLouderLayoutSearchTarget,
  type WorkLouderBotCatalog,
  type WorkLouderBotOrderSnapshot,
  type WorkLouderBotTarget,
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
  workLouderMergeNeighbor,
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

interface ProgrammableKeyEditorDraft {
  key: WorkLouderCreatorProgrammableKey;
  role: WorkLouderKeyRole;
  keycapId: WorkLouderCodexKeycapId;
  action: WorkLouderCodexAction | null;
  botTarget: WorkLouderBotTarget | null;
  customTaskAction: WorkLouderCodexAction | null;
  buddyOrderSnapshot: WorkLouderBotOrderSnapshot;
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
  const [keyEditor, setKeyEditor] = useState<ProgrammableKeyEditorDraft | null>(null);
  const [keycapQuery, setKeycapQuery] = useState('');
  const [editingPart, setEditingPart] = useState<WorkLouderCodexControlPart | null>(null);
  const [pressedParts, setPressedParts] = useState<ReadonlySet<WorkLouderCodexPreviewPart>>(
    () => new Set(),
  );
  const [encoderTurns, setEncoderTurns] = useState(0);
  const [analogStick, setAnalogStick] = useState<{ angle: number; distance: number } | null>(null);
  const settings = state?.settings ?? createWorkLouderCodexDefaultSettings(model);
  const profiles = useBotProfiles();
  const profileLoadState = useBotProfilesLoadState();
  const companionCloud = useCompanionCloud();
  const remoteBots = useRemoteBotsMirror();
  const deviceList = useDeviceLinkDeviceList();
  const revokedDevices = useSyncExternalStore(
    revokedDevicesStore.subscribe,
    revokedDevicesStore.getSnapshot,
  );
  const dataOwnerId = getDataOwnerGeneration().dataOwnerId;
  const hiddenRemoteKeySet = useMemo(
    () => new Set(readHiddenRemoteBotKeys(dataOwnerId)),
    [dataOwnerId, remoteBots],
  );
  const liveBotCatalog = useMemo(
    () =>
      buildWorkLouderBotCatalog({
        profiles,
        loadState: profileLoadState,
        remoteBots,
        cloud: companionCloud,
        devices: deviceList ?? [],
        hiddenRemoteKeys: hiddenRemoteKeySet,
        revokedDeviceIds: revokedDevices,
        t,
      }),
    [
      profiles,
      profileLoadState,
      remoteBots,
      companionCloud,
      deviceList,
      hiddenRemoteKeySet,
      revokedDevices,
      t,
    ],
  );
  const editorBotCatalog = useMemo(
    () =>
      keyEditor
        ? buildWorkLouderBotCatalog({
            profiles,
            loadState: profileLoadState,
            remoteBots,
            cloud: companionCloud,
            devices: deviceList ?? [],
            hiddenRemoteKeys: hiddenRemoteKeySet,
            revokedDeviceIds: revokedDevices,
            orderSnapshot: keyEditor.buddyOrderSnapshot,
            t,
          })
        : liveBotCatalog,
    [
      keyEditor,
      profiles,
      profileLoadState,
      remoteBots,
      companionCloud,
      deviceList,
      hiddenRemoteKeySet,
      revokedDevices,
      liveBotCatalog,
      t,
    ],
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
    void ensureBotProfilesLoaded();
  }, []);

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

  const closeKeyEditor = (): void => {
    setKeyEditor(null);
    setKeycapQuery('');
  };

  const openPartEditor = (key: WorkLouderCodexEditableKey): void => {
    if (key === 'analog' || key === 'encoder') {
      closeKeyEditor();
      setEditingPart(key);
      return;
    }
    const programmableKey: WorkLouderCreatorProgrammableKey =
      key === 'ACT10_ACT11' ? 'ACT10' : key;
    const role = workLouderKeyRole(settings.layout, programmableKey);
    const assignment = creatorCommandAssignment(settings.layout, programmableKey);
    const taskIndex = normalizeWorkLouderCreatorTaskKeys(settings.layout.taskKeys).indexOf(
      programmableKey,
    );
    setEditingPart(null);
    setKeycapQuery('');
    setKeyEditor({
      key: programmableKey,
      role,
      keycapId: assignment.keycapId,
      action: assignment.action?.type === 'bot' ? null : assignment.action,
      botTarget:
        assignment.action?.type === 'bot'
          ? {
              botId: assignment.action.botId,
              ...(assignment.action.deviceId ? { deviceId: assignment.action.deviceId } : {}),
            }
          : null,
      customTaskAction:
        taskIndex >= 0 && taskIndex < settings.customAgentKeys.length
          ? (settings.customAgentKeys[taskIndex] ?? null)
          : null,
      buddyOrderSnapshot: captureWorkLouderBotOrderSnapshot(liveBotCatalog),
    });
  };

  const resolvedDraftBot = useMemo(
    () =>
      keyEditor?.role === 'bot'
        ? resolveWorkLouderBotBinding(keyEditor.botTarget, editorBotCatalog, t)
        : null,
    [keyEditor, editorBotCatalog, t],
  );

  const keyEditorMerged = Boolean(
    keyEditor && workLouderMergeForKey(layoutMerges, keyEditor.key),
  );

  const keyEditorTaskIndex = useMemo(() => {
    if (!keyEditor || keyEditor.role !== 'task') return -1;
    const selected = new Set(normalizeWorkLouderCreatorTaskKeys(settings.layout.taskKeys));
    selected.add(keyEditor.key);
    const nextTaskKeys = workLouderTaskKeysForLayout({
      ...settings.layout,
      taskKeys: WORKLOUDER_CREATOR_PROGRAMMABLE_KEYS.filter((item) => selected.has(item)),
    });
    return nextTaskKeys.indexOf(keyEditor.key);
  }, [keyEditor, settings.layout]);

  const canSaveKeyEditor = Boolean(
    state &&
      !saving &&
      keyEditor &&
      (keyEditor.role === 'task' ||
        (keyEditor.role === 'action' && Boolean(keyEditor.keycapId)) ||
        (keyEditor.role === 'bot' &&
          Boolean(keyEditor.botTarget) &&
          (resolvedDraftBot?.status === 'available' || resolvedDraftBot?.status === 'paused'))),
  );

  const saveKeyEditor = (): void => {
    if (!keyEditor || !canSaveKeyEditor) return;
    const draft = keyEditor;
    const layout = cloneWorkLouderCodexLayout(settings.layout);
    const selectedTaskKeys = new Set(normalizeWorkLouderCreatorTaskKeys(layout.taskKeys));

    if (draft.role === 'task') {
      selectedTaskKeys.add(draft.key);
      layout.taskKeys = workLouderTaskKeysForLayout({
        ...layout,
        taskKeys: WORKLOUDER_CREATOR_PROGRAMMABLE_KEYS.filter((item) =>
          selectedTaskKeys.has(item),
        ),
      });
      const current = layout.slots[draft.key];
      if (current?.action?.type === 'bot') {
        layout.slots[draft.key] = { ...current, action: null };
        if (draft.key === 'ACT10') {
          layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
        }
      }
    } else if (draft.role === 'bot' && draft.botTarget) {
      selectedTaskKeys.delete(draft.key);
      layout.taskKeys = workLouderTaskKeysForLayout({
        ...layout,
        taskKeys: WORKLOUDER_CREATOR_PROGRAMMABLE_KEYS.filter((item) =>
          selectedTaskKeys.has(item),
        ),
      });
      const current = creatorCommandAssignment(layout, draft.key);
      const committedTarget = resolvedDraftBot?.target ?? draft.botTarget;
      layout.slots[draft.key] = {
        ...current,
        action: {
          type: 'bot',
          botId: committedTarget.botId,
          ...(committedTarget.deviceId ? { deviceId: committedTarget.deviceId } : {}),
        },
      };
      if (draft.key === 'ACT10') {
        layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
      }
    } else {
      selectedTaskKeys.delete(draft.key);
      layout.taskKeys = workLouderTaskKeysForLayout({
        ...layout,
        taskKeys: WORKLOUDER_CREATOR_PROGRAMMABLE_KEYS.filter((item) =>
          selectedTaskKeys.has(item),
        ),
      });
      const merged = workLouderMergeForKey(workLouderLayoutMerges(layout), draft.key)?.origin === draft.key;
      let keycapId = canonicalizeWorkLouderCodexKeycapId(draft.keycapId);
      if (keycapId !== 'MIC' && merged !== isWorkLouderCodexDoubleKeycap(keycapId)) {
        keycapId = merged ? 'EMPT5' : 'EMPT1';
      }
      applyCommandKeycap(layout, draft.key, keycapId);
      layout.slots[draft.key] = {
        ...creatorCommandAssignment(layout, draft.key),
        keycapId,
        action: draft.action,
      };
      if (draft.key === 'ACT10') {
        layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
      }
      layout.taskKeys = workLouderTaskKeysForLayout(layout);
    }

    const patch: WorkLouderCodexSettingsPatch = {};
    const layoutChanged = JSON.stringify(layout) !== JSON.stringify(settings.layout);
    if (layoutChanged) patch.layout = layout;

    if (draft.role === 'task' && settings.agentSource === 'custom') {
      const nextTaskIndex = normalizeWorkLouderCreatorTaskKeys(layout.taskKeys).indexOf(draft.key);
      if (
        nextTaskIndex >= 0 &&
        nextTaskIndex < settings.customAgentKeys.length &&
        JSON.stringify(settings.customAgentKeys[nextTaskIndex] ?? null) !==
          JSON.stringify(draft.customTaskAction)
      ) {
        const customAgentKeys = settings.customAgentKeys.map((item) => (item ? { ...item } : null));
        customAgentKeys[nextTaskIndex] = draft.customTaskAction;
        patch.customAgentKeys = customAgentKeys;
      }
    }

    if (Object.keys(patch).length > 0) {
      void setSettings(patch);
    }
    closeKeyEditor();
  };

  const mergeEditingKey = (
    origin: WorkLouderCreatorProgrammableKey,
    direction: WorkLouderMergeDirection,
  ): void => {
    const cover = workLouderMergeNeighbor(origin, direction);
    const keepBot = keyEditor?.key === origin && keyEditor.role === 'bot';
    const currentAssignment = creatorCommandAssignment(settings.layout, origin);
    const nextKeycap = isWorkLouderCodexMicrophoneKeycap(
      keyEditor?.key === origin ? keyEditor.keycapId : currentAssignment.keycapId,
    )
      ? 'MIC'
      : isWorkLouderCodexDoubleKeycap(
            keyEditor?.key === origin ? keyEditor.keycapId : currentAssignment.keycapId,
          )
        ? (keyEditor?.key === origin ? keyEditor.keycapId : currentAssignment.keycapId)
        : 'EMPT5';

    patchLayout((layout) => {
      layout.merges = addWorkLouderMerge(workLouderLayoutMerges(layout), origin, direction);
      layout.separateMicrophoneKeys = workLouderMicrophoneKeysSeparate(layout.merges);
      if (cover) {
        // Clear the covered slot so splitting later restores a clean blank key instead of resurrecting a stale binding.
        layout.slots[cover] = { keycapId: 'EMPT1', action: null };
        if (cover === 'ACT10') {
          layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
        }
      }
      const assignment = creatorCommandAssignment(layout, origin);
      layout.slots[origin] = { ...assignment, keycapId: nextKeycap };
      if (origin === 'ACT10') {
        layout.slots.ACT10_ACT11 = { ...layout.slots.ACT10 };
      }
      layout.taskKeys = workLouderTaskKeysForLayout(layout);
    });

    setKeyEditor((current) =>
      current && current.key === origin
        ? {
            ...current,
            role: keepBot ? 'bot' : 'action',
            keycapId: nextKeycap,
          }
        : current,
    );
  };

  const splitEditingKey = (key: WorkLouderCreatorProgrammableKey): void => {
    const previous = creatorCommandAssignment(settings.layout, key);
    const activeKeycap = keyEditor?.key === key ? keyEditor.keycapId : previous.keycapId;
    const wasMic = isWorkLouderCodexMicrophoneKeycap(activeKeycap);
    const nextKeycap: WorkLouderCodexKeycapId = wasMic
      ? 'MIC'
      : isWorkLouderCodexDoubleKeycap(activeKeycap)
        ? 'EMPT1'
        : activeKeycap;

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

    setKeyEditor((current) =>
      current && current.key === key
        ? {
            ...current,
            keycapId: nextKeycap,
          }
        : current,
    );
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
            ? (actionLabel(settings.customAgentKeys[index] ?? null, t, state, liveBotCatalog) ??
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
      const target =
        assignment.action?.type === 'bot'
          ? {
              botId: assignment.action.botId,
              ...(assignment.action.deviceId ? { deviceId: assignment.action.deviceId } : {}),
            }
          : null;
      const resolved = resolveWorkLouderBotBinding(target, liveBotCatalog, t);
      return {
        legend: key,
        name: resolved.label ?? t('settings.shortcuts.workLouderCodex.actions.botUnavailable'),
        description: t('settings.shortcuts.workLouderCodex.agentKeys.role.bot'),
        unavailable: resolved.status === 'unavailable',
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
          actionLabel(action, t, state, liveBotCatalog) ??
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
                suppressTooltips={keyEditor !== null || editingPart !== null}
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

          {/* Task keys follow one shared order unless set to "custom"; individual key
              roles (task, action, or buddy) are configured directly on the board above. */}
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

          {/* Unified single-dialog editor for all programmable keys (task, action, or buddy). */}
          <WorkLouderCodexKeycapPicker
            open={keyEditor !== null}
            slot={keyEditor?.key ?? null}
            double={Boolean(
              keyEditor &&
                workLouderMergeForKey(layoutMerges, keyEditor.key)?.origin === keyEditor.key,
            )}
            showKeycapLibrary={keyEditor?.role === 'action'}
            autoFocusSearch={false}
            saveDisabled={!canSaveKeyEditor}
            selectedKeycapId={keyEditor?.keycapId ?? null}
            query={keycapQuery}
            onQueryChange={setKeycapQuery}
            onOpenChange={(open) => {
              if (!open) closeKeyEditor();
            }}
            onSelect={(keycapId) =>
              setKeyEditor((current) => (current ? { ...current, keycapId } : current))
            }
            onCancel={closeKeyEditor}
            onSave={saveKeyEditor}
            header={
              keyEditor ? (
                <SettingsRow
                  wrap
                  flush
                  title={t('settings.shortcuts.workLouderCodex.agentKeys.role.label')}
                  hint={t(
                    `settings.shortcuts.workLouderCodex.agentKeys.role.descriptions.${keyEditor.role}`,
                  )}
                  trailing={
                    <CreatorKeyRoleChoice
                      role={keyEditor.role}
                      disabled={!state || saving}
                      disableTask={keyEditorMerged}
                      disableTaskTitle={t(
                        'settings.shortcuts.workLouderCodex.agentKeys.role.taskDisabledMerged',
                      )}
                      taskLabel={t('settings.shortcuts.workLouderCodex.agentKeys.role.task')}
                      actionLabel={t('settings.shortcuts.workLouderCodex.agentKeys.role.action')}
                      botLabel={t('settings.shortcuts.workLouderCodex.agentKeys.role.bot')}
                      ariaLabel={t('settings.shortcuts.workLouderCodex.agentKeys.role.label')}
                      onChange={(nextRole) => {
                        if (nextRole === 'task' && keyEditorMerged) return;
                        setKeyEditor((current) =>
                          current ? { ...current, role: nextRole } : current,
                        );
                      }}
                    />
                  }
                />
              ) : undefined
            }
            body={
              keyEditor ? (
                <div className="flex flex-col">
                  {keyEditor.role === 'task' ? (
                    <p className="pb-3 text-12 leading-[1.45] text-[var(--text-secondary)]">
                      {t('settings.shortcuts.workLouderCodex.agentKeys.taskHint')}
                    </p>
                  ) : null}
                  {keyEditor.role === 'bot' ? (
                    <>
                      <SettingsRow
                        wrap
                        flush
                        title={t('settings.shortcuts.workLouderCodex.actions.openBot')}
                        hint={t('settings.shortcuts.workLouderCodex.actions.openBotDescription')}
                        trailing={
                          <WorkLouderCodexBotSelect
                            botTarget={keyEditor.botTarget}
                            catalog={editorBotCatalog}
                            disabled={!state || saving}
                            onChange={(botTarget) =>
                              setKeyEditor((current) =>
                                current ? { ...current, botTarget } : current,
                              )
                            }
                            onRetryLoad={() => void ensureBotProfilesLoaded(true)}
                          />
                        }
                      />
                      {resolvedDraftBot?.status === 'unavailable' ? (
                        <p className="pb-3 text-12 leading-[1.45] text-[var(--error-fg)]">
                          {t('settings.shortcuts.workLouderCodex.actions.botUnavailableNotice')}
                        </p>
                      ) : resolvedDraftBot?.status === 'paused' ? (
                        <p className="pb-3 text-12 leading-[1.45] text-[var(--text-secondary)]">
                          {t('settings.shortcuts.workLouderCodex.actions.botPausedNotice')}
                        </p>
                      ) : editorBotCatalog.loadState === 'ready' &&
                        editorBotCatalog.totalSelectable === 0 &&
                        !keyEditor.botTarget ? (
                        <p className="pb-3 text-12 leading-[1.45] text-[var(--text-secondary)]">
                          {t('settings.shortcuts.workLouderCodex.actions.botEmptyNotice')}
                        </p>
                      ) : null}
                    </>
                  ) : null}
                  <KeyMergeControls
                    origin={keyEditor.key}
                    merges={layoutMerges}
                    disabled={!state || saving}
                    onMerge={(direction) => mergeEditingKey(keyEditor.key, direction)}
                    onSplit={() => splitEditingKey(keyEditor.key)}
                  />
                  {keyEditor.role === 'task' &&
                    settings.agentSource === 'custom' &&
                    keyEditorTaskIndex >= 0 &&
                    keyEditorTaskIndex < WORKLOUDER_CODEX_AGENT_SLOT_COUNT && (
                      <SettingsRow
                        wrap
                        flush
                        title={t('settings.shortcuts.workLouderCodex.agentKeys.source.options.custom')}
                        hint={t(
                          'settings.shortcuts.workLouderCodex.agentKeys.customDescription',
                        )}
                        trailing={
                          <WorkLouderCodexActionSelect
                            action={keyEditor.customTaskAction}
                            state={state}
                            skills={enabledSkills}
                            disabled={!state || saving}
                            emptyLabel={t('settings.shortcuts.workLouderCodex.agentKeys.newTask')}
                            allowTasks
                            allowKeycaps
                            botCatalog={editorBotCatalog}
                            onChange={(customTaskAction) =>
                              setKeyEditor((current) =>
                                current ? { ...current, customTaskAction } : current,
                              )
                            }
                          />
                        }
                      />
                    )}
                </div>
              ) : null
            }
            copy={{
              title: keyEditor
                ? t('settings.shortcuts.workLouderCodex.layout.editor.keyTitleWithSlot', {
                    key: keyEditor.key,
                  })
                : t('settings.shortcuts.workLouderCodex.layout.editor.keyTitle'),
              description: t('settings.shortcuts.workLouderCodex.layout.editor.keyDescription'),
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
                    action={keyEditor?.action ?? null}
                    state={state}
                    skills={enabledSkills}
                    disabled={!state || saving || !keyEditor}
                    allowVoice
                    botCatalog={editorBotCatalog}
                    emptyLabel={t('settings.shortcuts.workLouderCodex.commandKeys.builtIn')}
                    onChange={(action) =>
                      setKeyEditor((current) => (current ? { ...current, action } : current))
                    }
                  />
                }
              />
              {keyEditor ? (
                <KeyMergeControls
                  origin={keyEditor.key}
                  merges={layoutMerges}
                  disabled={!state || saving}
                  onMerge={(direction) => mergeEditingKey(keyEditor.key, direction)}
                  onSplit={() => splitEditingKey(keyEditor.key)}
                />
              ) : null}
            </div>
          </WorkLouderCodexKeycapPicker>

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
  botCatalog: WorkLouderBotCatalog,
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
      return (
        resolveWorkLouderBotBinding(
          { botId: action.botId, ...(action.deviceId ? { deviceId: action.deviceId } : {}) },
          botCatalog,
          t,
        ).label ?? t('settings.shortcuts.workLouderCodex.actions.botUnavailable')
      );
    case 'task':
      return (
        state?.taskOptions.find((task) => task.id === action.sessionId)?.title ?? action.sessionId
      );
  }
}

export type { WorkLouderCodexSettingsPatch };
