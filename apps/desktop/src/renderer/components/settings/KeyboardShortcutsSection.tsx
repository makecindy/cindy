import { voiceInputSettings } from './VoiceInputSection.settings-search';
import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { appShortcutSettings, keyboardShortcutsSettings } from './KeyboardShortcutsSection.settings-search';
import { useSettingsSubpageScroll } from './useSettingsSubpageScroll';
import { useSettingsSubpageBack } from './useSettingsEscape';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { SearchInput } from '@/components/ui/search-input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import {
  ShortcutCombo,
  ShortcutModifierPreview,
  ShortcutTokenGroups,
} from '@/components/ui/shortcut-combo';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { ResetGroupButton, RestoreDefaultButton } from '@/components/ui/reset-buttons';
import {
  SETTINGS_PAGE_DIVIDER,
  SettingsBlock,
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import { useTranslation } from 'react-i18next';
import { AlertTriangle, ChevronRight, Keyboard, Lock, Package, X } from 'lucide-react';

import { useBotProfiles } from '@/features/bots/botStore';
import { withoutShadowedBots } from '@/features/bots/companionCloudPresentation';
import { useCompanionCloud } from '@/features/bots/companionCloudStore';
import { botOpenRoute } from '@/features/bots/botNavigation';
import { cn } from '@/lib/utils';
import {
  APP_SHORTCUT_DEFINITIONS,
  APP_SHORTCUT_GROUPS,
  SWITCH_SESSION_SHORTCUT_IDS,
  appShortcutCombosEqual,
  comboToElectronAccelerator,
  companionIdFromShortcut,
  companionShortcutId,
  createAppShortcutComboFromEvent,
  findInteractiveAppShortcutConflict,
  findYieldedAppShortcutReason,
  formatAppShortcutCombo,
  getAppShortcutDefinition,
  isAppShortcutAvailableOnPlatform,
  isAppShortcutComboBindable,
  isAppShortcutId,
  isAppShortcutModifierCode,
  isAppShortcutOverrideYieldedToVoice,
  isCompanionShortcutId,
  isGlobalAppShortcutComboUsable,
  matchesAppShortcutSearch,
  type AppShortcutCombo,
  type AppShortcutDefinition,
  type AppShortcutGroup,
  type AppShortcutId,
  type AppShortcutModifiers,
  type AppShortcutOverrides,
  type ShortcutKeyToken,
  type YieldedAppShortcutReason,
} from '../../../shared/appShortcuts';
import { isSystemReservedShortcut } from '../../../shared/keyboardReserved';
import {
  getAppShortcutCombos,
  getAppShortcutGlobalFailures,
  getAppShortcutLinuxX11,
  getAppShortcutOverrides,
  getAppShortcutPlatform,
  getVoiceShortcutCombos,
  getWaylandGlobalShortcutsStatus,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import {
  EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  type WaylandGlobalShortcutsStatus,
} from '../../../shared/waylandGlobalShortcuts';
import { dispatchDesktopShortcutCommand } from '@/lib/desktopShortcutCommands';
import { takeShortcutRecordingRequest } from '@/lib/shortcutRecordingRequest';
import { getVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { useComposerSendShortcutPreference } from '@/hooks/useComposerSendShortcutPreference';
import { tokenizeVoiceInputShortcut } from '@/voice-input/shortcut';
import { useTerminalPreferCtrlShortcuts } from '@/lib/terminalShortcutPriority';
import { useVimModeEnabled } from '@/lib/vimModePreference';
import { useWorkLouderCodex } from '@/hooks/useWorkLouderCodex';
import { useXboxGamepad } from '@/hooks/useXboxGamepad';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { WorkLouderCodexEntry, WorkLouderCodexSettings } from './WorkLouderCodexSettings';
import { AwayGuardShortcutDescription } from './AwayGuardShortcutRow';
import {
  isWorkLouderModel,
  VISIBLE_WORKLOUDER_MODELS,
  type WorkLouderModel,
} from '../../../shared/workLouderCodex';
import {
  GAMEPAD_FAMILIES,
  VISIBLE_GAMEPAD_FAMILIES,
  type GamepadFamily,
} from '../../../shared/xboxGamepad';
import { XboxGamepadEntry, XboxGamepadSettings } from './XboxGamepadSettings';

const log = createLogger('settings:keyboard-shortcuts');
const SWITCH_SESSION_SET = new Set<AppShortcutId>(SWITCH_SESSION_SHORTCUT_IDS);
const DISPLAY_GROUPS: readonly DisplayGroupId[] = [...APP_SHORTCUT_GROUPS, 'companions'];

const CONTEXTUAL_HINT_SHORTCUT_IDS = new Set<AppShortcutId>([
  'command-palette',
  'session-next-attention',
  'region-screenshot',
  'archive-or-complete-task',
  'delete-task',
  'fork-task',
  'cycle-permission-mode',
  'open-terminal',
  'close-tab-or-window',
  'search-in-project',
  'away-guard',
]);

const EMPTY_MODIFIERS: AppShortcutModifiers = {
  ctrl: false,
  alt: false,
  shift: false,
  meta: false,
};

type HardwarePane = 'list' | 'accessories' | WorkLouderModel | GamepadFamily;
type ShortcutFilterMode = 'all' | 'customized' | 'unset';
type DisplayGroupId = AppShortcutGroup | 'companions';

type CaptureMode = null | { kind: 'search' } | { kind: 'record'; id: AppShortcutId };

interface RecordingError {
  id: AppShortcutId;
  message: string;
}

interface PendingConflict {
  targetId: AppShortcutId;
  conflictId: AppShortcutId;
  combo: AppShortcutCombo;
}

interface ShortcutRowEntry {
  def: AppShortcutDefinition;
  yieldedReason: YieldedAppShortcutReason | null;
}

function modifiersFromEvent(e: KeyboardEvent): AppShortcutModifiers {
  return { ctrl: e.ctrlKey, alt: e.altKey, shift: e.shiftKey, meta: e.metaKey };
}

function shouldShowHardwareOutside(
  state: { devicePresent: boolean | null; settings: { deviceEnabled: boolean } } | null | undefined,
): boolean {
  return state?.devicePresent === true || state?.settings.deviceEnabled === true;
}

function getConfiguredCombos(id: AppShortcutId, overrides: AppShortcutOverrides): AppShortcutCombo[] {
  const saved = overrides[id];
  return isAppShortcutOverrideYieldedToVoice(id, saved, getVoiceShortcutCombos()) ? [saved] : getAppShortcutCombos(id);
}

export function KeyboardShortcutsSection({
  scrollRef,
}: {
  scrollRef?: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation();
  const platform = getAppShortcutPlatform();
  const linuxX11 = getAppShortcutLinuxX11();
  const snapshotJson = useSyncExternalStore(subscribeAppShortcuts, () =>
    JSON.stringify({
      overrides: getAppShortcutOverrides(),
      globalFailures: getAppShortcutGlobalFailures(),
      voiceCombosForYield: getVoiceShortcutCombos(),
      waylandGlobalShortcuts:
        typeof getWaylandGlobalShortcutsStatus === 'function'
          ? getWaylandGlobalShortcutsStatus()
          : EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
    }),
  );
  const { overrides, globalFailures, voiceCombosForYield, waylandGlobalShortcuts } = useMemo(
    () => JSON.parse(snapshotJson),
    [snapshotJson],
  ) as {
    overrides: Partial<Record<AppShortcutId, AppShortcutCombo | null>>;
    globalFailures: AppShortcutId[];
    voiceCombosForYield: AppShortcutCombo[];
    waylandGlobalShortcuts: WaylandGlobalShortcutsStatus;
  };

  const [terminalPreferCtrl, setTerminalPreferCtrl] = useTerminalPreferCtrlShortcuts();
  const [vimModeEnabled, setVimModeEnabled] = useVimModeEnabled();
  const { preference: sendShortcutPreference } = useComposerSendShortcutPreference();
  const [captureMode, setCaptureMode] = useState<CaptureMode>(null);
  const [liveModifiers, setLiveModifiers] = useState<AppShortcutModifiers>(EMPTY_MODIFIERS);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<ShortcutFilterMode>('all');
  const [expandedUnsetGroups, setExpandedUnsetGroups] = useState<
    Partial<Record<DisplayGroupId, boolean>>
  >({});
  const [quickSwitchExpanded, setQuickSwitchExpanded] = useState(false);
  const [resetAllConfirmOpen, setResetAllConfirmOpen] = useState(false);
  const [toolbarStuck, setToolbarStuck] = useState(false);
  const toolbarSentinelRef = useRef<HTMLDivElement | null>(null);
  const [hardwarePane, setHardwarePane] = useState<HardwarePane>('list');
  const [hardwareReturnTo, setHardwareReturnTo] = useState<'list' | 'accessories'>('list');
  const [error, setError] = useState<RecordingError | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const mutationRequestIdRef = useRef(0);

  const recordingId = captureMode?.kind === 'record' ? captureMode.id : null;
  const captureSearch = captureMode?.kind === 'search';

  const { entry: searchEntry, activation: searchActivation, openSetting } = useSettingsSearchNavigation();
  useEffect(() => {
    if (searchEntry?.tab !== 'shortcuts') return;
    setHardwarePane('list');
    setSearchQuery('');
    setCaptureMode(null);
    setFilterMode('all');
    const recordRequest = takeShortcutRecordingRequest();
    if (searchEntry.targetId.startsWith('settings-shortcut-')) {
      const targetId = searchEntry.targetId.slice('settings-shortcut-'.length);
      if (SWITCH_SESSION_SET.has(targetId as AppShortcutId)) {
        setQuickSwitchExpanded(true);
      } else if (isAppShortcutId(targetId)) {
        const def = getAppShortcutDefinition(targetId);
        setExpandedUnsetGroups((prev) => ({ ...prev, [def.group]: true }));
        if (recordRequest === targetId && def.rebindable) startRecording(targetId);
      }
    }
  }, [searchEntry, searchActivation]);

  useEffect(() => {
    const sentinel = toolbarSentinelRef.current;
    if (!sentinel || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry) setToolbarStuck(!entry.isIntersecting);
      },
      { root: scrollRef?.current ?? null, threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [scrollRef, hardwarePane]);

  const back = () => setHardwarePane(hardwarePane === 'accessories' ? 'list' : hardwareReturnTo);
  useSettingsSubpageBack(hardwarePane === 'list' ? null : back);
  const depth =
    hardwarePane === 'list' ? 0 : hardwarePane === 'accessories' || hardwareReturnTo === 'list' ? 1 : 2;
  const captureScroll = useSettingsSubpageScroll(scrollRef, depth, searchActivation);
  const openHardwarePane = (pane: HardwarePane) => {
    captureScroll();
    setHardwarePane(pane);
  };
  const openDevice = (device: WorkLouderModel | GamepadFamily, from: 'list' | 'accessories') => {
    setHardwareReturnTo(from);
    openHardwarePane(device);
  };

  useEffect(() => {
    if (new URLSearchParams(window.location.search).get('workLouderCodex') === '1') {
      setHardwareReturnTo('list');
      setHardwarePane('codex-micro');
    }
  }, []);

  const workLouderBoards = {
    'codex-micro': useWorkLouderCodex({ model: 'codex-micro', watchConnection: true }),
    'creator-micro-2': useWorkLouderCodex({ model: 'creator-micro-2', watchConnection: true }),
  };
  const gamepads = {
    xbox: useXboxGamepad({ family: 'xbox', watchConnection: true }),
    playstation: useXboxGamepad({ family: 'playstation', watchConnection: true }),
    nintendo: useXboxGamepad({ family: 'nintendo', watchConnection: true }),
    generic: useXboxGamepad({ family: 'generic', watchConnection: true }),
  };
  const connectedWorkLouderModels = VISIBLE_WORKLOUDER_MODELS.filter((model) =>
    shouldShowHardwareOutside(workLouderBoards[model].state),
  );
  const connectedGamepadFamilies = VISIBLE_GAMEPAD_FAMILIES.filter((family) =>
    shouldShowHardwareOutside(gamepads[family].state),
  );

  const beginShortcutAction = useCallback(() => {
    const requestId = ++mutationRequestIdRef.current;
    setError(null);
    setGlobalError(null);
    setPendingConflict(null);
    return requestId;
  }, []);

  const reportMutationError = useCallback(
    (requestId: number, err: unknown, id?: AppShortcutId) => {
      if (requestId !== mutationRequestIdRef.current) return;
      const ipcError = extractIpcError(err);
      const message = ipcError?.code === 'APP_SHORTCUT_UNAVAILABLE'
        ? `${ipcError.message.replace(`[${ipcError.code}] `, '')} · ${t('settings.shortcuts.errors.globalOccupied')}`
        : t(ipcError?.code === 'INVALID_PARAMS'
          ? 'settings.shortcuts.errors.notBindable'
          : 'settings.shortcuts.errors.saveFailed');
      if (id) setError({ id, message });
      else setGlobalError(message);
    },
    [t],
  );

  const runMutation = useCallback(
    (task: () => Promise<unknown>, id?: AppShortcutId) => {
      const requestId = beginShortcutAction();
      void task().catch((err: unknown) => {
        if (id) log.warn('shortcut mutation failed', id, err);
        reportMutationError(requestId, err, id);
      });
    },
    [beginShortcutAction, reportMutationError],
  );

  const handleResetOne = useCallback(
    (id: AppShortcutId) => runMutation(() => window.electronAPI.appShortcuts.clearOverride(id), id),
    [runMutation],
  );

  const handleClearOne = useCallback(
    (id: AppShortcutId) => {
      setCaptureMode(null);
      if (isCompanionShortcutId(id)) {
        handleResetOne(id);
        return;
      }
      runMutation(() => window.electronAPI.appShortcuts.setOverride(id, null), id);
    },
    [handleResetOne, runMutation],
  );

  const handleResetAll = () => {
    setCaptureMode(null);
    setResetAllConfirmOpen(false);
    runMutation(() => window.electronAPI.appShortcuts.resetAll());
  };

  const startRecording = (id: AppShortcutId) => {
    beginShortcutAction();
    setCaptureMode({ kind: 'record', id });
  };

  const resetFilters = () => {
    setSearchQuery('');
    setCaptureMode(null);
    setFilterMode('all');
  };

  const profiles = useBotProfiles();
  const cloud = useCompanionCloud();
  const availableCompanions = useMemo(
    () =>
      new Set(
        withoutShadowedBots(profiles, cloud)
          .filter((bot) => botOpenRoute(bot).state)
          .map((bot) => companionShortcutId(bot.id)),
      ),
    [profiles, cloud],
  );
  const platformDefs = useMemo(() => {
    const companionIds = new Set([
      ...availableCompanions,
      ...Object.keys(overrides).filter(isCompanionShortcutId),
    ]);
    return [...APP_SHORTCUT_DEFINITIONS, ...Array.from(companionIds, getAppShortcutDefinition)].filter(
      (def) => isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11, window.electronAPI?.osRelease),
    );
  }, [availableCompanions, overrides, linuxX11, platform]);

  const customizedCount = platformDefs.filter((def) => def.id in overrides).length;
  const hasAnyOverride = customizedCount > 0;

  const itemLabel = useCallback(
    (def: AppShortcutDefinition) => {
      if (isCompanionShortcutId(def.id)) {
        const botId = companionIdFromShortcut(def.id);
        return (
          profiles.find((bot) => bot.id === botId)?.name ||
          t('settings.imBot.replyTarget.missingCompanion')
        );
      }
      return t(def.labelKey, { defaultValue: def.id });
    },
    [profiles, t],
  );

  const voiceShortcut = getVoiceInputSettings().shortcut;
  const voiceShortcutTokens = tokenizeVoiceInputShortcut(voiceShortcut);
  const sendShortcutTokenGroups: ShortcutKeyToken[][] = (() => {
    const enterGroup: ShortcutKeyToken[] = [{ label: 'Enter', isSymbol: false }];
    const modEnterGroup: ShortcutKeyToken[] =
      platform === 'darwin'
        ? [
            { label: '⌘', isSymbol: true },
            { label: 'Enter', isSymbol: false },
          ]
        : [
            { label: 'Ctrl', isSymbol: false },
            { label: 'Enter', isSymbol: false },
          ];
    if (sendShortcutPreference === 'modifier-enter') return [modEnterGroup];
    if (sendShortcutPreference === 'smart') return [enterGroup, modEnterGroup];
    return [enterGroup];
  })();
  const cheatsheetFirst = getAppShortcutCombos('shortcut-cheatsheet')[0];

  const validateCombo = useCallback(
    (
      id: AppShortcutId,
      combo: AppShortcutCombo,
    ):
      | { kind: 'ok' }
      | { kind: 'error'; message: string }
      | { kind: 'conflict'; conflictId: AppShortcutId } => {
      if (!isAppShortcutComboBindable(combo)) {
        return { kind: 'error', message: t('settings.shortcuts.errors.notBindable') };
      }
      const family = platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : 'other';
      if (isSystemReservedShortcut(combo, family)) {
        return { kind: 'error', message: t('settings.shortcuts.errors.systemReserved') };
      }
      const selfDef = getAppShortcutDefinition(id);
      if (
        selfDef.menuBacked &&
        platform === 'darwin' &&
        comboToElectronAccelerator(combo, 'darwin') === null
      ) {
        return { kind: 'error', message: t('settings.shortcuts.errors.menuAccelerator') };
      }
      if (selfDef.scope === 'global' && !isGlobalAppShortcutComboUsable(combo, platform)) {
        return { kind: 'error', message: t('settings.shortcuts.errors.globalUnusable') };
      }
      if (getVoiceShortcutCombos().some((voice) => appShortcutCombosEqual(voice, combo))) {
        return { kind: 'error', message: t('settings.shortcuts.errors.voiceConflict') };
      }
      const conflictId = findInteractiveAppShortcutConflict(
        id,
        combo,
        getAppShortcutOverrides(),
        platform,
        [],
        linuxX11,
        window.electronAPI?.osRelease,
      );
      if (conflictId) {
        const conflictDef = getAppShortcutDefinition(conflictId);
        if (
          conflictDef.rebindable &&
          isAppShortcutAvailableOnPlatform(conflictId, platform, linuxX11, window.electronAPI?.osRelease)
        ) {
          return { kind: 'conflict', conflictId };
        }
        return {
          kind: 'error',
          message: t('settings.shortcuts.errors.conflict', { name: itemLabel(conflictDef) }),
        };
      }
      return { kind: 'ok' };
    },
    [itemLabel, linuxX11, platform, t],
  );

  useEffect(() => {
    if (!captureMode) {
      setLiveModifiers(EMPTY_MODIFIERS);
      return;
    }
    document.body.dataset.appShortcutRecording = '1';
    window.electronAPI?.appShortcuts?.setRecording(true);
    const stop = () => {
      setLiveModifiers(EMPTY_MODIFIERS);
      setCaptureMode(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        stop();
        return;
      }
      if (captureMode.kind === 'search') {
        const combo = createAppShortcutComboFromEvent(e);
        if (!combo) return;
        setSearchQuery(formatAppShortcutCombo(combo, platform));
        setFilterMode('all');
        stop();
        return;
      }
      const targetId = captureMode.id;
      if (
        (e.key === 'Backspace' || e.key === 'Delete') &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.shiftKey
      ) {
        if (getConfiguredCombos(targetId, getAppShortcutOverrides()).length > 0) handleClearOne(targetId);
        stop();
        return;
      }
      if (isAppShortcutModifierCode(e.code)) {
        setLiveModifiers(modifiersFromEvent(e));
        return;
      }
      const combo = createAppShortcutComboFromEvent(e);
      if (!combo) return;
      if (getAppShortcutCombos(targetId).some((c) => appShortcutCombosEqual(c, combo))) {
        stop();
        return;
      }
      const verdict = validateCombo(targetId, combo);
      if (verdict.kind === 'error') {
        beginShortcutAction();
        setError({ id: targetId, message: verdict.message });
      } else if (verdict.kind === 'conflict') {
        beginShortcutAction();
        setPendingConflict({ targetId, conflictId: verdict.conflictId, combo });
      } else {
        runMutation(() => window.electronAPI.appShortcuts.setOverride(targetId, combo), targetId);
      }
      stop();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (captureMode.kind === 'record' && isAppShortcutModifierCode(e.code)) {
        setLiveModifiers(modifiersFromEvent(e));
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('keyup', onKeyUp, true);
    window.addEventListener('blur', stop);
    return () => {
      delete document.body.dataset.appShortcutRecording;
      window.electronAPI?.appShortcuts?.setRecording(false);
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('keyup', onKeyUp, true);
      window.removeEventListener('blur', stop);
    };
  }, [beginShortcutAction, captureMode, handleClearOne, platform, runMutation, validateCombo]);

  const handleReplaceConflict = async (conflict: PendingConflict) => {
    const requestId = beginShortcutAction();
    const verdict = validateCombo(conflict.targetId, conflict.combo);
    if (verdict.kind !== 'conflict' || verdict.conflictId !== conflict.conflictId) {
      setError({
        id: conflict.targetId,
        message:
          verdict.kind === 'error' ? verdict.message : t('settings.shortcuts.errors.saveFailed'),
      });
      return;
    }
    const currentOverrides = getAppShortcutOverrides();
    const hadPrevOverride = conflict.conflictId in currentOverrides;
    const prevOverrideValue = currentOverrides[conflict.conflictId];
    try {
      await window.electronAPI.appShortcuts.setOverride(conflict.conflictId, null);
      try {
        await window.electronAPI.appShortcuts.setOverride(conflict.targetId, conflict.combo);
      } catch (err) {
        if (hadPrevOverride) {
          await window.electronAPI.appShortcuts
            .setOverride(conflict.conflictId, prevOverrideValue ?? null)
            .catch(() => {});
        } else {
          await window.electronAPI.appShortcuts
            .clearOverride(conflict.conflictId)
            .catch(() => {});
        }
        throw err;
      }
    } catch (err: unknown) {
      log.warn('replace conflict override failed', err);
      reportMutationError(requestId, err, conflict.targetId);
    }
  };

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const searchTerms = normalizedSearch ? normalizedSearch.split(/\s+/).filter(Boolean) : [];
  const isFiltering = searchTerms.length > 0 || filterMode !== 'all';

  const matchesDefFilter = useCallback(
    (def: AppShortcutDefinition): boolean => {
      const combos = getConfiguredCombos(def.id, overrides);
      if (filterMode === 'customized' && !(def.id in overrides)) return false;
      if (filterMode === 'unset' && combos.length > 0) return false;
      if (searchTerms.length === 0) return true;
      return matchesAppShortcutSearch(
        searchQuery,
        `${itemLabel(def)} ${t(def.descriptionKey, { defaultValue: '' })} ${def.id}`,
        combos,
        platform,
      );
    },
    [filterMode, itemLabel, overrides, platform, searchQuery, searchTerms.length, t],
  );

  const quickSwitchDefs = SWITCH_SESSION_SHORTCUT_IDS.map((id) => getAppShortcutDefinition(id)).filter(
    (def) => isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11, window.electronAPI?.osRelease),
  );
  const matchedQuickSwitchDefs = quickSwitchDefs.filter(matchesDefFilter);
  const matchesQuickSwitchRange =
    filterMode === 'all' &&
    searchTerms.length > 0 &&
    `${t('settings.shortcuts.quickSwitchRange.label')} ${t('settings.shortcuts.quickSwitchRange.description')}`
      .toLowerCase()
      .includes(normalizedSearch);
  const quickSwitchSlots =
    matchedQuickSwitchDefs.length === 0 && matchesQuickSwitchRange
      ? quickSwitchDefs
      : matchedQuickSwitchDefs;
  const showQuickSwitchRow = quickSwitchSlots.length > 0;
  const quickSwitchOpen = quickSwitchExpanded || (isFiltering && matchedQuickSwitchDefs.length > 0);

  const showWaylandScreenshotRow = useMemo(() => {
    if (!waylandGlobalShortcuts.isWayland || platformDefs.some((def) => def.id === 'region-screenshot')) {
      return false;
    }
    if (filterMode !== 'all') return false;
    if (searchTerms.length === 0) return true;
    const screenshotDef = getAppShortcutDefinition('region-screenshot');
    const haystack = [
      itemLabel(screenshotDef),
      t('settings.shortcuts.waylandScreenshotUnavailable'),
      t('settings.shortcuts.waylandUnsupportedBadge'),
      screenshotDef.id,
    ]
      .join(' ')
      .toLowerCase();
    return searchTerms.every((term) => haystack.includes(term));
  }, [filterMode, itemLabel, platformDefs, searchTerms, t, waylandGlobalShortcuts.isWayland]);

  const groupedSections = useMemo(() => {
    const byGroup = new Map<DisplayGroupId, AppShortcutDefinition[]>();
    for (const group of DISPLAY_GROUPS) byGroup.set(group, []);
    for (const def of platformDefs) {
      if (SWITCH_SESSION_SET.has(def.id) || !matchesDefFilter(def)) continue;
      byGroup.get(isCompanionShortcutId(def.id) ? 'companions' : def.group)?.push(def);
    }
    return DISPLAY_GROUPS.map((group) => {
      const defs = byGroup.get(group) ?? [];
      const hasQuickSwitch = group === 'navigation' && showQuickSwitchRow;
      const hasWaylandScreenshot = group === 'navigation' && showWaylandScreenshotRow;
      const toEntry = (def: AppShortcutDefinition): ShortcutRowEntry => ({
        def,
        yieldedReason:
          getAppShortcutCombos(def.id).length === 0
            ? findYieldedAppShortcutReason(def.id, overrides, platform, voiceCombosForYield, linuxX11, window.electronAPI?.osRelease)
            : null,
      });
      if (isFiltering || group === 'companions') {
        return {
          group,
          primaryEntries: defs.map(toEntry),
          collapsedUnsetEntries: [] as ShortcutRowEntry[],
          hasQuickSwitch,
          hasWaylandScreenshot,
          count: defs.length + (hasQuickSwitch ? 1 : 0) + (hasWaylandScreenshot ? 1 : 0),
        };
      }
      const primaryEntries: ShortcutRowEntry[] = [];
      const collapsedUnsetEntries: ShortcutRowEntry[] = [];
      for (const def of defs) {
        const entry = toEntry(def);
        const keepVisible =
          getAppShortcutCombos(def.id).length > 0 ||
          def.id in overrides ||
          recordingId === def.id ||
          error?.id === def.id ||
          pendingConflict?.targetId === def.id ||
          entry.yieldedReason !== null;
        (keepVisible ? primaryEntries : collapsedUnsetEntries).push(entry);
      }
      return {
        group,
        primaryEntries,
        collapsedUnsetEntries,
        hasQuickSwitch,
        hasWaylandScreenshot,
        count: defs.length + (hasQuickSwitch ? 1 : 0) + (hasWaylandScreenshot ? 1 : 0),
      };
    }).filter((section) => section.count > 0);
  }, [
    error?.id,
    isFiltering,
    linuxX11,
    matchesDefFilter,
    overrides,
    pendingConflict?.targetId,
    platform,
    platformDefs,
    recordingId,
    showQuickSwitchRow,
    showWaylandScreenshotRow,
    voiceCombosForYield,
  ]);

  if (isWorkLouderModel(hardwarePane)) {
    return <WorkLouderCodexSettings model={hardwarePane} onBack={back} />;
  }
  if ((GAMEPAD_FAMILIES as readonly string[]).includes(hardwarePane)) {
    return <XboxGamepadSettings family={hardwarePane as GamepadFamily} onBack={back} />;
  }
  if (hardwarePane === 'accessories') {
    return (
      <div className="flex flex-col gap-6">
        <SettingsPageHeader
          title={t(keyboardShortcutsSettings.shortcutsAccessoriesTitle.titleKey)}
          onBack={back}
          backLabel={t('settings.shortcuts.accessories.back')}
          backProps={{ 'data-setting-id': keyboardShortcutsSettings.shortcutsAccessoriesTitle.id }}
        />
        <SettingsCard className="flex flex-col">
          {VISIBLE_WORKLOUDER_MODELS.map((model) => (
            <WorkLouderCodexEntry
              key={model}
              model={model}
              state={workLouderBoards[model].state}
              loading={workLouderBoards[model].loading}
              grouped
              onOpen={() => openDevice(model, 'accessories')}
            />
          ))}
          {VISIBLE_GAMEPAD_FAMILIES.map((family) => (
            <XboxGamepadEntry
              key={family}
              family={family}
              state={gamepads[family].state}
              loading={gamepads[family].loading}
              grouped
              onOpen={() => openDevice(family, 'accessories')}
            />
          ))}
        </SettingsCard>
      </div>
    );
  }

  const hasLiveModifiers =
    liveModifiers.ctrl || liveModifiers.alt || liveModifiers.shift || liveModifiers.meta;

  const renderShortcutRow = ({ def, yieldedReason }: ShortcutRowEntry) => {
    const setting = appShortcutSettings[def.id];
    const controlSetting =
      isCompanionShortcutId(def.id) || def.hiddenInSettings
        ? keyboardShortcutsSettings.shortcuts
        : appShortcutSettings[def.id];
    const isRecording = recordingId === def.id;
    const customized = def.id in overrides;
    const combos = getConfiguredCombos(def.id, overrides);
    const hasBinding = combos.length > 0;
    const isCompanion = isCompanionShortcutId(def.id);
    const unavailable = isCompanionShortcutId(def.id) && !availableCompanions.has(def.id);
    const labelText = itemLabel(def);
    const descriptionText = unavailable
      ? t('bots.directMessage.unavailable')
      : t(def.descriptionKey, { defaultValue: '' });
    const showHint =
      Boolean(descriptionText) &&
      (unavailable || isCompanion || CONTEXTUAL_HINT_SHORTCUT_IDS.has(def.id));
    const conflict = pendingConflict?.targetId === def.id ? pendingConflict : null;
    const rowError =
      error?.id === def.id
        ? error.message
        : hasBinding && !yieldedReason && globalFailures.includes(def.id)
          ? t('settings.shortcuts.errors.globalOccupied')
          : null;
    const yieldedMessage = yieldedReason
      ? yieldedReason.kind === 'voice'
        ? t(customized ? 'settings.shortcuts.yielded.savedVoice' : 'settings.shortcuts.yielded.voice')
        : t('settings.shortcuts.yielded.shortcut', {
            name: itemLabel(getAppShortcutDefinition(yieldedReason.ownerId)),
          })
      : null;

    return (
      <div
        id={setting?.targetId}
        key={def.id}
        className={cn(
          'group/row scroll-mt-28 flex flex-col px-4 transition-colors duration-[var(--motion-fast)]',
          showHint ? 'py-3' : 'py-2.5',
          isRecording ? 'bg-[var(--surface-hover)]' : 'hover:bg-[var(--surface-hover)]',
          SETTINGS_PAGE_DIVIDER,
        )}
      >
        <div className="flex min-h-7 items-center gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              {isCompanion && (
                <span
                  aria-hidden="true"
                  className="flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface-chip)] text-11 font-medium text-[var(--text-secondary)]"
                >
                  {labelText.trim().charAt(0).toUpperCase() || '?'}
                </span>
              )}
              <p
                title={!showHint && descriptionText ? descriptionText : undefined}
                className="truncate text-13 font-medium leading-[1.45] text-[var(--settings-section-sublabel)]"
              >
                {labelText}
              </p>
              {customized && !unavailable && (
                <Tip text={t('settings.shortcuts.customizedBadge')}>
                  <span
                    aria-label={t('settings.shortcuts.customizedBadge')}
                    className="size-1.5 shrink-0 rounded-full bg-[var(--focus-ring)]"
                  />
                </Tip>
              )}
              {def.scope === 'global' && (
                <span className="shrink-0 rounded-[4px] bg-[var(--surface-chip)] px-1.5 py-px text-11 font-normal text-[var(--text-secondary)]">
                  {t('settings.shortcuts.badges.global')}
                </span>
              )}
              {!def.rebindable && (
                <span className="shrink-0 rounded-[4px] bg-[var(--surface-chip)] px-1.5 py-px text-11 font-normal text-[var(--text-tertiary)]">
                  {t('settings.shortcuts.badges.systemConvention')}
                </span>
              )}
            </div>
            {showHint &&
              (def.id === 'away-guard' ? (
                <AwayGuardShortcutDescription
                  description={descriptionText}
                  yieldedMessage={yieldedMessage}
                  showStatus={!isRecording && !conflict && !rowError}
                />
              ) : (
                <p className="truncate text-12 leading-[1.4] text-[var(--text-secondary)]">
                  {descriptionText}
                </p>
              ))}
            {def.id !== 'away-guard' && yieldedMessage && !isRecording && !conflict && !rowError && (
              <p id={`shortcut-${def.id}-yielded`} className="text-11 leading-[1.4] text-[var(--text-tertiary)]">{yieldedMessage}</p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {isRecording ? (
              <>
                <span className="hidden text-11 text-[var(--text-tertiary)] sm:inline">
                  {t(
                    hasBinding
                      ? 'settings.shortcuts.recordingHint'
                      : 'settings.shortcuts.recordingHintUnset',
                  )}
                </span>
                <span
                  role="status"
                  aria-live="polite"
                  className="inline-flex h-7 min-w-[108px] items-center justify-center gap-1.5 rounded-lg border border-[var(--focus-ring)] bg-[var(--surface-elevated)] px-2.5 text-12 font-medium text-[var(--text-primary)] ring-2 ring-[var(--focus-ring-soft)]"
                >
                  {hasLiveModifiers ? (
                    <>
                      <ShortcutModifierPreview
                        modifiers={liveModifiers}
                        platform={platform}
                        size="sm"
                      />
                      <span className="text-11 text-[var(--text-secondary)]">
                        {t('settings.shortcuts.recordingWaitKey')}
                      </span>
                    </>
                  ) : (
                    t('settings.shortcuts.recording')
                  )}
                </span>
                <Button
                  data-settings-search-action="Cancel recording the keyboard shortcut"
                  variant="secondary"
                  size="sm"
                  compact
                  tone="quiet"
                  type="button"
                  onClick={() => setCaptureMode(null)}
                >
                  {t('settings.shortcuts.cancel')}
                </Button>
              </>
            ) : unavailable ? (
              <>
                {hasBinding ? (
                  <ShortcutCombo combos={combos} platform={platform} tone="muted" />
                ) : (
                  <span className="text-12 text-[var(--text-tertiary)]">
                    {t('settings.shortcuts.none')}
                  </span>
                )}
                <Tip text={t('settings.shortcuts.clearBinding')}>
                  <Button
                    data-setting-id={controlSetting.id}
                    variant="secondary"
                    tone="quiet"
                    size="sm"
                    type="button"
                    onClick={() => handleClearOne(def.id)}
                    className="w-7 px-0 text-[var(--text-tertiary)] hover:text-[var(--text-danger)]"
                    aria-label={t('settings.shortcuts.deleteAria', { name: labelText })}
                  >
                    <X size={14} aria-hidden />
                  </Button>
                </Tip>
              </>
            ) : !def.rebindable ? (
              <div className="inline-flex items-center gap-1.5">
                <Lock size={12} aria-hidden="true" className="shrink-0 text-[var(--text-tertiary)]" />
                {hasBinding ? (
                  <ShortcutCombo combos={combos} platform={platform} tone="muted" />
                ) : (
                  <span className="text-12 text-[var(--text-tertiary)]">
                    {t('settings.shortcuts.none')}
                  </span>
                )}
              </div>
            ) : (
              <>
                {(customized || hasBinding) && (
                  <div className="flex items-center gap-0.5 opacity-0 transition-opacity duration-[var(--motion-fast)] group-hover/row:opacity-100 group-focus-within/row:opacity-100">
                    {customized && (
                      <RestoreDefaultButton
                        data-setting-id={controlSetting.id}
                        label={t('settings.shortcuts.reset')}
                        onClick={() => handleResetOne(def.id)}
                      />
                    )}
                    {hasBinding && (
                      <Tip text={t('settings.shortcuts.clearBinding')}>
                        <Button
                          data-setting-id={controlSetting.id}
                          variant="secondary"
                          tone="quiet"
                          size="sm"
                          type="button"
                          onClick={() => handleClearOne(def.id)}
                          className="w-7 px-0 text-[var(--text-tertiary)] hover:text-[var(--text-danger)]"
                          aria-label={t('settings.shortcuts.deleteAria', { name: labelText })}
                        >
                          <X size={14} aria-hidden />
                        </Button>
                      </Tip>
                    )}
                  </div>
                )}

                <Tip text={t('settings.shortcuts.clickToEdit')}>
                  <button
                    data-setting-id={controlSetting.id}
                    type="button"
                    onClick={() => startRecording(def.id)}
                    aria-label={t('settings.shortcuts.editAria', { name: labelText })}
                    aria-describedby={def.id !== 'away-guard' && yieldedMessage && !rowError && !conflict ? `shortcut-${def.id}-yielded` : undefined}
                    className={cn(
                      'group/keycap inline-flex items-center justify-end rounded-lg transition-colors duration-[var(--motion-fast)]',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                      hasBinding
                        ? '-mx-1 -my-1 px-1 py-1 hover:bg-[var(--surface-hover)]'
                        : 'h-6 border border-transparent px-2 text-12 font-normal text-[var(--text-tertiary)] group-hover/row:border-[var(--settings-theme-card-border)] group-hover/row:bg-[var(--surface-chip)] group-hover/row:text-[var(--text-primary)]',
                    )}
                  >
                    {hasBinding ? (
                      <ShortcutCombo combos={combos} platform={platform} tone={yieldedReason ? 'muted' : 'default'} />
                    ) : (
                      t('settings.shortcuts.clickToSet')
                    )}
                  </button>
                </Tip>
              </>
            )}
          </div>
        </div>

        {rowError && !isRecording && (
          <p className="mt-1.5 text-12 text-[var(--error-fg)]">{rowError}</p>
        )}

        {conflict && !isRecording && (
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-3 py-2">
            <div className="flex min-w-0 items-center gap-2 text-12 text-[var(--text-primary)]">
              <AlertTriangle size={14} className="shrink-0 text-[var(--warning-fg)]" aria-hidden />
              <span>
                {t('settings.shortcuts.conflictBar.message', {
                  combo: formatAppShortcutCombo(conflict.combo, platform),
                  name: itemLabel(getAppShortcutDefinition(conflict.conflictId)),
                })}
              </span>
            </div>
            <div className="flex shrink-0 items-center gap-1.5">
              <Button
                data-settings-search-action="Replace the conflicting shortcut binding"
                type="button"
                variant="secondary"
                size="sm"
                compact
                onClick={() => void handleReplaceConflict(conflict)}
              >
                {t('settings.shortcuts.conflictBar.replace')}
              </Button>
              <Button
                data-settings-search-action="Re-record this keyboard shortcut"
                type="button"
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                onClick={() => startRecording(def.id)}
              >
                {t('settings.shortcuts.conflictBar.rerecord')}
              </Button>
              <Button
                data-settings-search-action="Cancel resolving the keyboard shortcut conflict"
                type="button"
                variant="secondary"
                tone="quiet"
                size="sm"
                compact
                onClick={() => setPendingConflict(null)}
              >
                {t('settings.shortcuts.cancel')}
              </Button>
            </div>
          </div>
        )}
      </div>
    );
  };

  const renderQuickSwitchRangeBlock = () => {
    const firstCombo = getAppShortcutCombos('switch-session-1')[0];
    const lastCombo = getAppShortcutCombos('switch-session-9')[0];

    return (
      <div
        id={keyboardShortcutsSettings.quickSwitchRange.targetId}
        className={cn('scroll-mt-28 flex flex-col', SETTINGS_PAGE_DIVIDER)}
      >
        <button
          data-setting-id={keyboardShortcutsSettings.quickSwitchRange.id}
          type="button"
          aria-expanded={quickSwitchOpen}
          onClick={() => setQuickSwitchExpanded((prev) => !prev)}
          className="flex w-full items-center gap-3 px-4 py-3 text-left transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]"
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-13 font-medium leading-[1.45] text-[var(--settings-section-sublabel)]">
              {t('settings.shortcuts.quickSwitchRange.label')}
            </span>
            <span className="truncate text-12 leading-[1.4] text-[var(--text-secondary)]">
              {t('settings.shortcuts.quickSwitchRange.description')}
            </span>
          </span>
          {firstCombo && lastCombo ? (
            <ShortcutCombo
              combos={[firstCombo, lastCombo]}
              platform={platform}
              separator="–"
              className="shrink-0"
            />
          ) : (
            <span className="shrink-0 text-12 text-[var(--text-tertiary)]">
              {t('settings.shortcuts.none')}
            </span>
          )}
          <ChevronRight
            size={14}
            aria-hidden
            className={cn(
              'shrink-0 text-[var(--text-tertiary)] transition-transform duration-[var(--motion-fast)]',
              quickSwitchOpen && 'rotate-90',
            )}
          />
        </button>

        {quickSwitchOpen && (
          <div className="mx-4 mb-3.5 rounded-lg border border-[var(--settings-theme-card-border)] bg-[var(--perm-code-bg)] p-2">
            <div className="grid grid-cols-1 gap-x-3 gap-y-1 sm:grid-cols-3">
              {quickSwitchSlots.map((slotDef) => {
                const slotNum =
                  (SWITCH_SESSION_SHORTCUT_IDS as readonly AppShortcutId[]).indexOf(slotDef.id) + 1;
                const slotRecording = recordingId === slotDef.id;
                const slotCustomized = slotDef.id in overrides;
                const slotCombos = getAppShortcutCombos(slotDef.id);
                const slotError = error?.id === slotDef.id ? error.message : null;
                const slotConflict =
                  pendingConflict?.targetId === slotDef.id ? pendingConflict : null;
                const slotName = itemLabel(slotDef);
                return (
                  <div
                    key={slotDef.id}
                    id={`settings-shortcut-${slotDef.id}`}
                    className="group/slot scroll-mt-28 flex flex-col gap-1 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--surface-hover)]"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-12 font-medium tabular-nums text-[var(--text-secondary)]">
                        {t('settings.shortcuts.quickSwitchRange.slot', { index: slotNum })}
                        {slotCustomized && (
                          <span
                            aria-hidden="true"
                            className="size-1.5 shrink-0 rounded-full bg-[var(--focus-ring)]"
                          />
                        )}
                      </span>
                      <div className="flex items-center gap-0.5">
                        {!slotRecording && (slotCustomized || slotCombos.length > 0) && (
                          <div className="flex items-center opacity-0 transition-opacity duration-[var(--motion-fast)] group-hover/slot:opacity-100 group-focus-within/slot:opacity-100">
                            {slotCustomized && (
                              <RestoreDefaultButton
                                data-settings-search-action="Reset this quick task switch slot to default"
                                label={t('settings.shortcuts.reset')}
                                onClick={() => handleResetOne(slotDef.id)}
                              />
                            )}
                            {slotCombos.length > 0 && (
                              <Tip text={t('settings.shortcuts.clearBinding')}>
                                <Button
                                  data-settings-search-action="Clear this quick task switch slot binding"
                                  variant="secondary"
                                  tone="quiet"
                                  size="xs"
                                  type="button"
                                  onClick={() => handleClearOne(slotDef.id)}
                                  className="w-6 px-0 text-[var(--text-tertiary)] hover:text-[var(--text-danger)]"
                                  aria-label={t('settings.shortcuts.deleteAria', {
                                    name: slotName,
                                  })}
                                >
                                  <X size={12} aria-hidden />
                                </Button>
                              </Tip>
                            )}
                          </div>
                        )}
                        {slotRecording ? (
                          <Button
                            data-settings-search-action="Cancel recording quick task switch slot"
                            variant="secondary"
                            tone="quiet"
                            size="xs"
                            compact
                            type="button"
                            onClick={() => setCaptureMode(null)}
                          >
                            {t('settings.shortcuts.cancel')}
                          </Button>
                        ) : (
                          <button
                            data-settings-search-action="Record a shortcut for this quick task switch slot"
                            type="button"
                            onClick={() => startRecording(slotDef.id)}
                            aria-label={t('settings.shortcuts.editAria', { name: slotName })}
                            className={cn(
                              'group/keycap inline-flex items-center justify-end rounded-lg transition-colors',
                              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                              slotCombos.length === 0 &&
                                'px-1.5 py-0.5 text-11 text-[var(--text-tertiary)] hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)]',
                            )}
                          >
                            {slotCombos.length === 0 ? (
                              t('settings.shortcuts.none')
                            ) : (
                              <ShortcutCombo combos={[slotCombos[0]]} platform={platform} size="sm" />
                            )}
                          </button>
                        )}
                      </div>
                    </div>
                    {slotRecording && (
                      <span className="flex items-center gap-1 text-11 text-[var(--text-secondary)]">
                        {hasLiveModifiers ? (
                          <ShortcutModifierPreview
                            modifiers={liveModifiers}
                            platform={platform}
                            size="sm"
                          />
                        ) : (
                          t('settings.shortcuts.recording')
                        )}
                      </span>
                    )}
                    {slotError && !slotRecording && (
                      <span className="text-11 text-[var(--error-fg)]">{slotError}</span>
                    )}
                    {slotConflict && !slotRecording && (
                      <div className="flex flex-wrap items-center justify-between gap-1 rounded-[4px] border border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-2 py-1 text-11">
                        <span className="text-[var(--text-primary)]">
                          {t('settings.shortcuts.conflictBar.shortMessage', {
                            name: itemLabel(getAppShortcutDefinition(slotConflict.conflictId)),
                          })}
                        </span>
                        <Button
                          data-settings-search-action="Replace conflicting shortcut for this quick switch slot"
                          type="button"
                          variant="secondary"
                          size="xs"
                          compact
                          onClick={() => void handleReplaceConflict(slotConflict)}
                        >
                          {t('settings.shortcuts.conflictBar.replace')}
                        </Button>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </div>
    );
  };

  const jumpTargets = [
    ...groupedSections.map((section) => ({
      id: `settings-shortcuts-group-${section.group}`,
      label: t(`settings.shortcuts.groups.${section.group}`),
    })),
    {
      id: 'settings-shortcuts-group-compatibility',
      label: t('settings.shortcuts.compatibility.title'),
    },
  ];

  return (
    <SettingsSection
      variant="page"
      title={t('settings.shortcuts.title')}
      description={t('settings.shortcuts.subtitle')}
      action={
        <div className="flex shrink-0 items-center gap-2">
          <Button
            data-settings-search-action="Open keyboard shortcuts cheatsheet"
            variant="secondary"
            size="sm"
            compact
            type="button"
            onClick={() => dispatchDesktopShortcutCommand({ type: 'open-shortcut-cheatsheet' })}
          >
            <span>{t('settings.shortcuts.cheatsheetButton')}</span>
            {cheatsheetFirst && (
              <ShortcutCombo combos={[cheatsheetFirst]} platform={platform} size="sm" />
            )}
          </Button>
          {hasAnyOverride && (
            <ResetGroupButton
              data-setting-id={keyboardShortcutsSettings.shortcuts.id}
              label={t('settings.shortcuts.resetAll')}
              onClick={() => setResetAllConfirmOpen(true)}
            />
          )}
        </div>
      }
    >
      {(globalError ||
        connectedWorkLouderModels.length > 0 ||
        connectedGamepadFamilies.length > 0) && (
        <SettingsSection>
          {globalError && <span className="text-12 text-[var(--error-fg)]">{globalError}</span>}
          {connectedWorkLouderModels.map((model) => (
            <WorkLouderCodexEntry
              key={model}
              model={model}
              state={workLouderBoards[model].state}
              loading={workLouderBoards[model].loading}
              onOpen={() => openDevice(model, 'list')}
            />
          ))}
          {connectedGamepadFamilies.map((family) => (
            <XboxGamepadEntry
              key={family}
              family={family}
              state={gamepads[family].state}
              loading={gamepads[family].loading}
              onOpen={() => openDevice(family, 'list')}
            />
          ))}
        </SettingsSection>
      )}

      <div ref={toolbarSentinelRef} aria-hidden="true" className="-mb-9 h-px w-full" />
      <div
        data-settings-sticky-header
        className={cn(
          'sticky top-0 z-raised -mx-2 flex flex-col gap-2 rounded-xl border px-2.5 py-2 transition-colors duration-[var(--motion-fast)]',
          toolbarStuck
            ? 'border-[var(--settings-theme-card-border)] bg-[var(--settings-theme-card-bg)] shadow-[shadow:var(--shadow-menu)]'
            : 'border-transparent bg-transparent',
        )}
      >
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="min-w-[200px] flex-1">
            <SearchInput
              surface="page"
              value={searchQuery}
              onChange={(next) => {
                if (captureSearch) setCaptureMode(null);
                setSearchQuery(next);
              }}
              placeholder={t(
                captureSearch
                  ? 'settings.shortcuts.captureSearch.placeholder'
                  : 'settings.shortcuts.searchPlaceholder',
              )}
              aria-label={t('settings.shortcuts.searchPlaceholder')}
              data-settings-search-action="Filter keyboard shortcuts by name or key combination"
              inputClassName={cn(captureSearch && 'border-[var(--focus-ring)]')}
              trailing={
                <Tip
                  text={t(
                    captureSearch
                      ? 'settings.shortcuts.captureSearch.active'
                      : 'settings.shortcuts.captureSearch.enable',
                  )}
                >
                  <Button
                    type="button"
                    variant="secondary"
                    tone="quiet"
                    size="sm"
                    aria-pressed={captureSearch}
                    aria-label={t('settings.shortcuts.captureSearch.enable')}
                    data-settings-search-action="Filter shortcuts by pressing a key combination"
                    className={cn(
                      'w-7 px-0',
                      captureSearch
                        ? 'bg-[var(--accent-cta-bg)] text-[var(--surface-on-card)] hover:bg-[var(--accent-hover)]'
                        : 'text-[var(--text-tertiary)] hover:text-[var(--text-primary)]',
                    )}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() =>
                      setCaptureMode((prev) => (prev?.kind === 'search' ? null : { kind: 'search' }))
                    }
                  >
                    <Keyboard size={14} aria-hidden="true" />
                  </Button>
                </Tip>
              }
            />
          </div>
          <SegmentedControl<ShortcutFilterMode>
            data-settings-search-action="Filter keyboard shortcuts by customization status"
            aria-label={t('settings.shortcuts.filter.aria')}
            value={filterMode}
            onValueChange={setFilterMode}
            density="md"
            options={[
              { value: 'all', label: t('settings.shortcuts.filter.all') },
              {
                value: 'customized',
                label:
                  customizedCount > 0
                    ? t('settings.shortcuts.filter.customizedWithCount', {
                        count: customizedCount,
                      })
                    : t('settings.shortcuts.filter.customized'),
              },
              { value: 'unset', label: t('settings.shortcuts.filter.unset') },
            ]}
          />
        </div>

        {!isFiltering && groupedSections.length > 1 && (
          <nav
            aria-label={t('settings.shortcuts.jumpNav.aria')}
            className="flex items-center gap-1 overflow-x-auto pb-0.5"
          >
            {jumpTargets.map((target) => (
              <button
                key={target.id}
                type="button"
                data-settings-search-action="Jump to shortcut category section"
                onClick={() =>
                  document
                    .getElementById(target.id)
                    ?.scrollIntoView?.({ behavior: 'smooth', block: 'start' })
                }
                className="shrink-0 rounded-full px-2.5 py-1 text-12 font-medium text-[var(--text-tertiary)] transition-colors duration-[var(--motion-fast)] hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
              >
                {target.label}
              </button>
            ))}
          </nav>
        )}
      </div>

      {groupedSections.length === 0 ? (
        <SettingsCard>
          <SettingsBlock className="flex flex-col items-center gap-2.5 py-8 text-center text-13 text-[var(--text-secondary)]">
            <span>{t('settings.shortcuts.emptyFilter')}</span>
            {isFiltering && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                compact
                data-settings-search-action="Clear active shortcut search and status filters"
                onClick={resetFilters}
              >
                {t('settings.shortcuts.emptyFilterReset')}
              </Button>
            )}
          </SettingsBlock>
        </SettingsCard>
      ) : (
        groupedSections.map((section) => {
          const unsetExpanded = Boolean(expandedUnsetGroups[section.group]);
          return (
            <SettingsSection
              key={section.group}
              id={`settings-shortcuts-group-${section.group}`}
              className="scroll-mt-28"
              title={t(`settings.shortcuts.groups.${section.group}`)}
              count={section.count}
            >
              <SettingsCard className="flex flex-col">
                {section.primaryEntries.map(renderShortcutRow)}
                {section.hasWaylandScreenshot && (() => {
                  const screenshotDef = getAppShortcutDefinition('region-screenshot');
                  return (
                    <div
                      id={appShortcutSettings['region-screenshot']?.targetId}
                      key="region-screenshot-wayland"
                      className={cn('flex flex-col px-4 py-3', SETTINGS_PAGE_DIVIDER)}
                    >
                      <div className="flex items-center gap-3">
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex min-w-0 items-center gap-1.5">
                            <p className="truncate text-13 font-medium text-[var(--text-primary)]">
                              {itemLabel(screenshotDef)}
                            </p>
                            <span className="shrink-0 rounded-[4px] bg-[var(--surface-chip)] px-1.5 py-px text-11 font-normal text-[var(--text-secondary)]">
                              {t('settings.shortcuts.badges.global')}
                            </span>
                          </div>
                          <p className="text-12 leading-[1.4] text-[var(--text-secondary)]">
                            {t('settings.shortcuts.waylandScreenshotUnavailable')}
                          </p>
                        </div>
                        <span className="inline-flex min-w-[76px] shrink-0 items-center justify-center rounded-[4px] border border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)] px-2.5 py-1 text-12 font-medium text-[var(--text-tertiary)]">
                          {t('settings.shortcuts.waylandUnsupportedBadge')}
                        </span>
                      </div>
                    </div>
                  );
                })()}
                {section.hasQuickSwitch && renderQuickSwitchRangeBlock()}
                {unsetExpanded && section.collapsedUnsetEntries.map(renderShortcutRow)}
                {!isFiltering && section.collapsedUnsetEntries.length > 0 && (
                  <button
                    type="button"
                    aria-expanded={unsetExpanded}
                    data-settings-search-action="Toggle optional unset shortcuts in group"
                    onClick={() =>
                      setExpandedUnsetGroups((prev) => ({
                        ...prev,
                        [section.group]: !prev[section.group],
                      }))
                    }
                    className={cn(
                      'flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-12 font-medium text-[var(--text-tertiary)] transition-colors duration-[var(--motion-fast)]',
                      'hover:bg-[var(--surface-hover)] hover:text-[var(--text-primary)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
                      SETTINGS_PAGE_DIVIDER,
                    )}
                  >
                    <span className="inline-flex items-center gap-1.5">
                      <ChevronRight
                        size={14}
                        aria-hidden="true"
                        className={cn(
                          'shrink-0 transition-transform duration-[var(--motion-fast)]',
                          unsetExpanded && 'rotate-90',
                        )}
                      />
                      <span>
                        {unsetExpanded
                          ? t('settings.shortcuts.unsetGroup.collapse')
                          : t('settings.shortcuts.unsetGroup.expand', {
                              count: section.collapsedUnsetEntries.length,
                            })}
                      </span>
                    </span>
                    {!unsetExpanded && (
                      <span className="text-11 font-normal text-[var(--text-tertiary)]">
                        {t('settings.shortcuts.unsetGroup.optionalTag')}
                      </span>
                    )}
                  </button>
                )}
              </SettingsCard>
            </SettingsSection>
          );
        })
      )}

      <SettingsSection
        id="settings-shortcuts-group-compatibility"
        className="scroll-mt-28"
        title={t('settings.shortcuts.compatibility.title')}
      >
        <SettingsCard>
          <SettingsRow
            id={keyboardShortcutsSettings.terminalPreferCtrlShortcuts.targetId}
            className="scroll-mt-28"
            title={t('settings.shortcuts.compatibility.terminalPreferCtrl.label')}
            hint={t('settings.shortcuts.compatibility.terminalPreferCtrl.description')}
            trailing={
              <Switch
                data-setting-id={keyboardShortcutsSettings.terminalPreferCtrlShortcuts.id}
                checked={terminalPreferCtrl}
                onCheckedChange={setTerminalPreferCtrl}
                aria-label={t('settings.shortcuts.compatibility.terminalPreferCtrl.label')}
              />
            }
          />
          <SettingsRow
            id={keyboardShortcutsSettings.vimMode.targetId}
            className="scroll-mt-28"
            title={t('settings.shortcuts.compatibility.vimMode.label')}
            hint={t('settings.shortcuts.compatibility.vimMode.description')}
            trailing={
              <Switch
                data-setting-id={keyboardShortcutsSettings.vimMode.id}
                checked={vimModeEnabled}
                onCheckedChange={setVimModeEnabled}
                aria-label={t('settings.shortcuts.compatibility.vimMode.label')}
              />
            }
          />
          <SettingsRow
            id={keyboardShortcutsSettings.relatedVoiceInputShortcut.targetId}
            className="scroll-mt-28"
            data-setting-id={keyboardShortcutsSettings.relatedVoiceInputShortcut.id}
            title={t('settings.shortcuts.compatibility.voiceInput.label')}
            hint={t('settings.shortcuts.compatibility.voiceInput.description')}
            value={
              voiceShortcutTokens.length > 0 ? (
                <ShortcutTokenGroups groups={[voiceShortcutTokens]} />
              ) : (
                t('settings.shortcuts.none')
              )
            }
            chevron
            disabled={!openSetting}
            onClick={openSetting ? () => openSetting(voiceInputSettings.shortcutLabel) : undefined}
          />
          <SettingsRow
            id={keyboardShortcutsSettings.relatedMessageSendShortcut.targetId}
            className="scroll-mt-28"
            data-setting-id={keyboardShortcutsSettings.relatedMessageSendShortcut.id}
            title={t('settings.shortcuts.compatibility.messageSend.label')}
            hint={t('settings.shortcuts.compatibility.messageSend.description')}
            value={<ShortcutTokenGroups groups={sendShortcutTokenGroups} />}
            chevron
            disabled={!openSetting}
            onClick={openSetting ? () => openSetting(personalizationDetailsSettings.composerSendShortcutLabel) : undefined}
          />
          <SettingsRow
            data-setting-id={keyboardShortcutsSettings.shortcutsAccessoriesTitle.id}
            className="scroll-mt-28"
            onClick={() => openHardwarePane('accessories')}
            data-testid="settings-shortcuts-accessories"
            aria-label={t('settings.shortcuts.accessories.openAria')}
            lead={
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-chip)] text-[var(--text-secondary)]">
                <Package size={16} aria-hidden="true" />
              </span>
            }
            title={
              <span
                id={keyboardShortcutsSettings.shortcutsAccessoriesTitle.targetId}
                className="scroll-mt-28"
              >
                {t(keyboardShortcutsSettings.shortcutsAccessoriesTitle.titleKey)}
              </span>
            }
            hint={t(keyboardShortcutsSettings.shortcutsAccessoriesTitle.descriptionKey)}
            chevron
          />
        </SettingsCard>
      </SettingsSection>

      <ConfirmDialog
        open={resetAllConfirmOpen}
        onOpenChange={setResetAllConfirmOpen}
        title={t('settings.shortcuts.resetAllConfirm.heading')}
        description={t('settings.shortcuts.resetAllConfirm.message', {
          count: customizedCount,
        })}
        confirmText={t('settings.shortcuts.resetAll')}
        confirmVariant="destructive"
        onConfirm={handleResetAll}
      />
    </SettingsSection>
  );
}
