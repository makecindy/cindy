import { appShortcutSettings, keyboardShortcutsSettings } from './KeyboardShortcutsSection.settings-search';
import { useSettingsSubpageScroll } from './useSettingsSubpageScroll';
import { useSettingsSubpageBack } from './useSettingsEscape';
import { useSettingsSearchNavigation } from './SettingsSearchNavigation';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';
import { SearchInput } from '@/components/ui/search-input';
import { SegmentedControl } from '@/components/ui/segmented-control';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
/**
 * KeyboardShortcutsSection — Settings「键盘快捷键」tab 的主区块。
 *
 * 按 APP_SHORTCUT_GROUPS 分组呈现 shared/appShortcuts registry 里当前平台可用的
 * 应用级快捷键（含默认未绑定命令、可展开的 1–9 快速切换格、以及透明公开的
 * ⌘, / ⌘S / 只读 ⌘W），支持：
 * - 搜索（按名称 / 说明 / 键位）与状态筛选（全部 / 已自定义 / 未设置）；
 * - 直接点击右侧键帽进入录制态（无冗余编辑图标，保留 aria-label 与 data-setting-id 契约）；
 * - 冲突时提供行内「替换原绑定 / 重录 / 取消」一键解决条；
 * - 新增默认键位与既有自定义或语音输入碰撞自动让位时，展示轻提示；
 * - 底部提供「内置终端优先接收 Ctrl 快捷键」开关及语音输入 / 发送键跳转入口。
 *
 * 已检测或已启用的硬件设备继续出现在快捷键这一级，方便直接打开；
 * 「配件」始终列出全部可见设备，不因为某台已经出现在外面就从列表里拿掉。
 */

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
import {
  AlertTriangle,
  ChevronDown,
  ChevronRight,
  Package,
  RotateCcw,
  Trash2,
} from 'lucide-react';

import { cn } from '@/lib/utils';
import {
  SettingsBlock,
  SettingsCard,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import {
  APP_SHORTCUT_DEFINITIONS,
  APP_SHORTCUT_GROUPS,
  SWITCH_SESSION_SHORTCUT_IDS,
  appShortcutCombosEqual,
  comboToElectronAccelerator,
  createAppShortcutComboFromEvent,
  findInteractiveAppShortcutConflict,
  findYieldedAppShortcutReason,
  formatAppShortcutCombo,
  getAppShortcutDefinition,
  isAppShortcutAvailableOnPlatform,
  isAppShortcutComboBindable,
  isGlobalAppShortcutComboUsable,
  type AppShortcutCombo,
  type AppShortcutDefinition,
  type AppShortcutGroup,
  type AppShortcutId,
} from '../../../shared/appShortcuts';
import { isSystemReservedShortcut } from '../../../shared/keyboardReserved';
import {
  getAppShortcutCombos,
  getAppShortcutGlobalFailures,
  getAppShortcutLinuxX11,
  getAppShortcutOverrides,
  getAppShortcutPlatform,
  getWaylandGlobalShortcutsStatus,
  subscribeAppShortcuts,
} from '@/lib/appShortcutStore';
import {
  EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
  type WaylandGlobalShortcutsStatus,
} from '../../../shared/waylandGlobalShortcuts';
import { getVoiceInputSettings } from '@/hooks/useVoiceInputSettings';
import { voiceInputShortcutToAppShortcutCombo } from '@/voice-input/appShortcutConflict';
import { useTerminalPreferCtrlShortcuts } from '@/lib/terminalShortcutPriority';
import { useWorkLouderCodex } from '@/hooks/useWorkLouderCodex';
import { useXboxGamepad } from '@/hooks/useXboxGamepad';
import { createLogger } from '@/lib/logger';
import { extractIpcError } from '@/utils/ipcError';
import { WorkLouderCodexEntry, WorkLouderCodexSettings } from './WorkLouderCodexSettings';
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
import { RestoreDefaultButton } from '@/components/ui/reset-buttons';

const log = createLogger('settings:keyboard-shortcuts');

const SWITCH_SESSION_SET = new Set<AppShortcutId>(SWITCH_SESSION_SHORTCUT_IDS);

const ROW_DIVIDER_CLASS =
  'relative [&:not(:first-child)]:mt-px [&:not(:first-child)]:before:pointer-events-none [&:not(:first-child)]:before:absolute [&:not(:first-child)]:before:inset-x-4 [&:not(:first-child)]:before:-top-px [&:not(:first-child)]:before:h-px [&:not(:first-child)]:before:bg-[var(--settings-theme-card-border)]';

function shouldShowHardwareOutside(device: {
  present: boolean | null | undefined;
  enabled: boolean | undefined;
}): boolean {
  return device.present === true || device.enabled === true;
}

type HardwarePane = 'list' | 'accessories' | WorkLouderModel | GamepadFamily;
type ShortcutFilterMode = 'all' | 'customized' | 'unset';

function AccessoriesEntry({ onOpen }: { onOpen(): void }) {
  const { t } = useTranslation();
  return (
    <SettingsCard>
      <SettingsRow
        data-setting-id={keyboardShortcutsSettings.shortcutsAccessoriesTitle.id}
        onClick={onOpen}
        data-testid="settings-shortcuts-accessories"
        aria-label={t('settings.shortcuts.accessories.openAria')}
        lead={
          <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-[var(--surface-chip)] text-[var(--text-secondary)]">
            <Package size={18} aria-hidden="true" />
          </span>
        }
        title={
          <span id={keyboardShortcutsSettings.shortcutsAccessoriesTitle.targetId}>
            {t(keyboardShortcutsSettings.shortcutsAccessoriesTitle.titleKey)}
          </span>
        }
        hint={t(keyboardShortcutsSettings.shortcutsAccessoriesTitle.descriptionKey)}
        chevron
      />
    </SettingsCard>
  );
}

interface RecordingError {
  id: AppShortcutId;
  message: string;
}

interface PendingConflict {
  targetId: AppShortcutId;
  conflictId: AppShortcutId;
  combo: AppShortcutCombo;
}

export function KeyboardShortcutsSection({
  scrollRef,
  onSelectTab,
}: {
  scrollRef?: RefObject<HTMLDivElement | null>;
  onSelectTab?: (tab: 'general' | 'voice-input') => void;
}) {
  const { t } = useTranslation();
  const platform = getAppShortcutPlatform();
  const linuxX11 = getAppShortcutLinuxX11();
  // overrides 快照订阅: 改绑 / reset 后 main 广播 → appShortcutStore 通知 →
  // 这里重渲染。快照序列化做 useSyncExternalStore 的相等性判定; 全局快捷键
  // 注册失败列表同属一次广播, 一并纳入快照。
  const snapshotJson = useSyncExternalStore(subscribeAppShortcuts, () =>
    JSON.stringify({
      overrides: getAppShortcutOverrides(),
      globalFailures: getAppShortcutGlobalFailures(),
      waylandGlobalShortcuts:
        typeof getWaylandGlobalShortcutsStatus === 'function'
          ? getWaylandGlobalShortcutsStatus()
          : EMPTY_WAYLAND_GLOBAL_SHORTCUTS_STATUS,
    }),
  );
  const { overrides, globalFailures, waylandGlobalShortcuts } = JSON.parse(snapshotJson) as {
    overrides: Partial<Record<AppShortcutId, AppShortcutCombo | null>>;
    globalFailures: AppShortcutId[];
    waylandGlobalShortcuts: WaylandGlobalShortcutsStatus;
  };
  const [terminalPreferCtrl, setTerminalPreferCtrl] = useTerminalPreferCtrlShortcuts();
  const [recordingId, setRecordingId] = useState<AppShortcutId | null>(null);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [filterMode, setFilterMode] = useState<ShortcutFilterMode>('all');
  const [quickSwitchExpanded, setQuickSwitchExpanded] = useState(false);
  const [hardwarePane, setHardwarePane] = useState<HardwarePane>('list');
  const { entry: searchEntry, activation: searchActivation } = useSettingsSearchNavigation();
  useEffect(() => {
    if (searchEntry?.tab === 'shortcuts') {
      setHardwarePane('list');
      // 外部设置搜索跳转过来时清空页内过滤，确保目标锚点可见。
      setSearchQuery('');
      setFilterMode('all');
    }
  }, [searchEntry, searchActivation]);
  const [hardwareReturnTo, setHardwareReturnTo] = useState<'list' | 'accessories'>('list');
  const back = () => setHardwarePane(hardwarePane === 'accessories' ? 'list' : hardwareReturnTo);
  useSettingsSubpageBack(hardwarePane === 'list' ? null : back);
  const depth =
    hardwarePane === 'list' ? 0 : hardwarePane === 'accessories' || hardwareReturnTo === 'list' ? 1 : 2;
  const captureScroll = useSettingsSubpageScroll(scrollRef, depth, searchActivation);
  const openHardwarePane = (pane: HardwarePane) => {
    captureScroll();
    setHardwarePane(pane);
  };
  const workLouderCodex = useWorkLouderCodex({ model: 'codex-micro', watchConnection: true });
  const workLouderCreator = useWorkLouderCodex({
    model: 'creator-micro-2',
    watchConnection: true,
  });
  const workLouderBoards = {
    'codex-micro': workLouderCodex,
    'creator-micro-2': workLouderCreator,
  };
  const xboxGamepad = useXboxGamepad({ family: 'xbox', watchConnection: true });
  const playstationGamepad = useXboxGamepad({ family: 'playstation', watchConnection: true });
  const nintendoGamepad = useXboxGamepad({ family: 'nintendo', watchConnection: true });
  const genericGamepad = useXboxGamepad({ family: 'generic', watchConnection: true });
  const gamepads = {
    xbox: xboxGamepad,
    playstation: playstationGamepad,
    nintendo: nintendoGamepad,
    generic: genericGamepad,
  };
  const workLouderConnected = Object.fromEntries(
    VISIBLE_WORKLOUDER_MODELS.map((model) => [
      model,
      shouldShowHardwareOutside({
        present: workLouderBoards[model].state?.devicePresent,
        enabled: workLouderBoards[model].state?.settings.deviceEnabled,
      }),
    ]),
  ) as Record<WorkLouderModel, boolean>;
  const gamepadConnected = Object.fromEntries(
    GAMEPAD_FAMILIES.map((family) => [
      family,
      shouldShowHardwareOutside({
        present: gamepads[family].state?.devicePresent,
        enabled: gamepads[family].state?.settings.deviceEnabled,
      }),
    ]),
  ) as Record<GamepadFamily, boolean>;
  const [error, setError] = useState<RecordingError | null>(null);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const mutationRequestIdRef = useRef(0);
  const workLouderOpenRequested =
    new URLSearchParams(window.location.search).get('workLouderCodex') === '1';

  useEffect(() => {
    if (workLouderOpenRequested) {
      setHardwareReturnTo('list');
      setHardwarePane('codex-micro');
    }
  }, [workLouderOpenRequested]);

  const openDevice = (device: WorkLouderModel | GamepadFamily, from: 'list' | 'accessories') => {
    setHardwareReturnTo(from);
    openHardwarePane(device);
  };

  const mutationErrorMessage = useCallback(
    (err: unknown) => {
      // Decode the IPC envelope so persistence failures never look successful.
      const ipcError = extractIpcError(err);
      return t(
        ipcError?.code === 'INVALID_PARAMS'
          ? 'settings.shortcuts.errors.notBindable'
          : 'settings.shortcuts.errors.saveFailed',
      );
    },
    [t],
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
      const message = mutationErrorMessage(err);
      if (id) {
        setError({ id, message });
      } else {
        setGlobalError(message);
      }
    },
    [mutationErrorMessage],
  );

  const platformDefs = useMemo(
    () =>
      APP_SHORTCUT_DEFINITIONS.filter((def) =>
        isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11),
      ),
    [linuxX11, platform],
  );

  const hasAnyOverride = Object.keys(overrides).length > 0;
  const customizedCount = useMemo(
    () => platformDefs.filter((def) => def.id in overrides).length,
    [overrides, platformDefs],
  );

  const itemLabel = useCallback(
    (def: AppShortcutDefinition) => t(def.labelKey, { defaultValue: def.id }),
    [t],
  );

  const voiceShortcut = getVoiceInputSettings().shortcut;
  const voiceCombosForYield = useMemo<AppShortcutCombo[]>(() => {
    const combo = voiceShortcut && voiceInputShortcutToAppShortcutCombo(voiceShortcut);
    return combo ? [combo] : [];
  }, [voiceShortcut]);

  const cheatsheetDisplay = useMemo(() => {
    const first = getAppShortcutCombos('shortcut-cheatsheet')[0];
    return first ? formatAppShortcutCombo(first, platform) : '';
    // Recompute when overrides change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [platform, snapshotJson]);

  /** 录制到合法按键后的校验; 返回错误文案 / 可替换冲突 / null 通过。 */
  const validateCombo = useCallback(
    (
      id: AppShortcutId,
      combo: AppShortcutCombo,
    ): { kind: 'ok' } | { kind: 'error'; message: string } | { kind: 'conflict'; conflictId: AppShortcutId } => {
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
      const voice = getVoiceInputSettings().shortcut;
      const voiceCombo = voice && voiceInputShortcutToAppShortcutCombo(voice);
      if (voiceCombo && appShortcutCombosEqual(voiceCombo, combo)) {
        return { kind: 'error', message: t('settings.shortcuts.errors.voiceConflict') };
      }
      // 跨 id 冲突检测：包含所有当前生效的同域快捷键，若对方在当前会话可用且可改绑则给出「一键替换」选项。
      const conflictId = findInteractiveAppShortcutConflict(
        id,
        combo,
        getAppShortcutOverrides(),
        platform,
        [],
        linuxX11,
      );
      if (conflictId) {
        const conflictDef = getAppShortcutDefinition(conflictId);
        if (conflictDef.rebindable && isAppShortcutAvailableOnPlatform(conflictId, platform, linuxX11)) {
          return { kind: 'conflict', conflictId };
        }
        return {
          kind: 'error',
          message: t('settings.shortcuts.errors.conflict', {
            name: itemLabel(conflictDef),
          }),
        };
      }
      return { kind: 'ok' };
    },
    [itemLabel, linuxX11, platform, t],
  );

  // 录制态: window capture 全量吞键, 合法组合 → 校验 → 写 override。
  // 互斥双通道: body dataset 让 renderer 的 useAppShortcut 让路;
  // setRecording IPC 让 main 暂停菜单 accelerator 注册与 before-input 消费。
  useEffect(() => {
    if (!recordingId) return;
    document.body.dataset.appShortcutRecording = '1';
    window.electronAPI.appShortcuts.setRecording(true);
    const cancel = () => setRecordingId(null);
    const handler = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === 'Escape') {
        cancel();
        return;
      }
      const combo = createAppShortcutComboFromEvent(e);
      if (!combo) return; // 纯修饰键, 等主键
      if (getAppShortcutCombos(recordingId).some((c) => appShortcutCombosEqual(c, combo))) {
        cancel();
        return;
      }
      const verdict = validateCombo(recordingId, combo);
      if (verdict.kind === 'error') {
        beginShortcutAction();
        setError({ id: recordingId, message: verdict.message });
        cancel();
        return;
      }
      if (verdict.kind === 'conflict') {
        beginShortcutAction();
        setPendingConflict({
          targetId: recordingId,
          conflictId: verdict.conflictId,
          combo,
        });
        cancel();
        return;
      }
      const requestId = beginShortcutAction();
      window.electronAPI.appShortcuts.setOverride(recordingId, combo).catch((err: unknown) => {
        log.warn('setOverride failed', err);
        reportMutationError(requestId, err, recordingId);
      });
      cancel();
    };
    window.addEventListener('keydown', handler, true);
    window.addEventListener('blur', cancel);
    return () => {
      delete document.body.dataset.appShortcutRecording;
      window.electronAPI.appShortcuts.setRecording(false);
      window.removeEventListener('keydown', handler, true);
      window.removeEventListener('blur', cancel);
    };
  }, [beginShortcutAction, recordingId, reportMutationError, validateCombo]);

  const handleReplaceConflict = useCallback(
    async (conflict: PendingConflict) => {
      const requestId = beginShortcutAction();
      const verdict = validateCombo(conflict.targetId, conflict.combo);
      if (verdict.kind !== 'conflict' || verdict.conflictId !== conflict.conflictId) {
        setError({
          id: conflict.targetId,
          message: verdict.kind === 'error' ? verdict.message : t('settings.shortcuts.errors.saveFailed'),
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
          // 若写入新绑定失败，尽力回滚被清空的原绑定，避免出现“两边都丢了”。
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
    },
    [beginShortcutAction, reportMutationError, t, validateCombo],
  );

  const handleResetAll = useCallback(() => {
    const requestId = beginShortcutAction();
    setRecordingId(null);
    void window.electronAPI.appShortcuts.resetAll().catch((err: unknown) => {
      reportMutationError(requestId, err);
    });
  }, [beginShortcutAction, reportMutationError]);

  const handleResetOne = useCallback(
    (id: AppShortcutId) => {
      const requestId = beginShortcutAction();
      void window.electronAPI.appShortcuts.clearOverride(id).catch((err: unknown) => {
        reportMutationError(requestId, err, id);
      });
    },
    [beginShortcutAction, reportMutationError],
  );

  /** 删除绑定 = override 置 null, 该快捷键禁用 (显示"未设置")。 */
  const handleDeleteOne = useCallback(
    (id: AppShortcutId) => {
      const requestId = beginShortcutAction();
      setRecordingId(null);
      void window.electronAPI.appShortcuts.setOverride(id, null).catch((err: unknown) => {
        reportMutationError(requestId, err, id);
      });
    },
    [beginShortcutAction, reportMutationError],
  );

  const normalizedSearch = searchQuery.trim().toLowerCase();
  const searchTerms = useMemo(
    () => (normalizedSearch ? normalizedSearch.split(/\s+/).filter(Boolean) : []),
    [normalizedSearch],
  );

  const matchesDefFilter = useCallback(
    (def: AppShortcutDefinition): boolean => {
      const customized = def.id in overrides;
      const combos = getAppShortcutCombos(def.id);
      if (filterMode === 'customized' && !customized) return false;
      if (filterMode === 'unset' && combos.length > 0) return false;
      if (searchTerms.length === 0) return true;
      const label = itemLabel(def);
      const description = t(def.descriptionKey, { defaultValue: '' });
      const comboText = combos.map((c) => formatAppShortcutCombo(c, platform)).join(' ');
      const haystack = `${label} ${description} ${def.id} ${comboText}`.toLowerCase();
      return searchTerms.every((term) => haystack.includes(term));
    },
    [filterMode, itemLabel, overrides, platform, searchTerms, t],
  );

  const quickSwitchDefs = useMemo(
    () =>
      SWITCH_SESSION_SHORTCUT_IDS.map((id) => getAppShortcutDefinition(id)).filter((def) =>
        isAppShortcutAvailableOnPlatform(def.id, platform, linuxX11),
      ),
    [linuxX11, platform],
  );

  const matchedQuickSwitchDefs = useMemo(
    () => quickSwitchDefs.filter(matchesDefFilter),
    [matchesDefFilter, quickSwitchDefs],
  );

  const showQuickSwitchRow =
    matchedQuickSwitchDefs.length > 0 ||
    (filterMode === 'all' &&
      searchTerms.length > 0 &&
      `${t('settings.shortcuts.quickSwitchRange.label')} ${t('settings.shortcuts.quickSwitchRange.description')}`
        .toLowerCase()
        .includes(normalizedSearch));

  const quickSwitchOpen =
    quickSwitchExpanded ||
    ((searchTerms.length > 0 || filterMode !== 'all') && matchedQuickSwitchDefs.length > 0);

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
    const byGroup = new Map<AppShortcutGroup, AppShortcutDefinition[]>();
    for (const group of APP_SHORTCUT_GROUPS) byGroup.set(group, []);
    for (const def of platformDefs) {
      if (SWITCH_SESSION_SET.has(def.id)) continue;
      if (!matchesDefFilter(def)) continue;
      byGroup.get(def.group)?.push(def);
    }
    return APP_SHORTCUT_GROUPS.map((group) => {
      const defs = byGroup.get(group) ?? [];
      const hasQuickSwitch = group === 'navigation' && showQuickSwitchRow;
      const hasWaylandScreenshot = group === 'navigation' && showWaylandScreenshotRow;
      return {
        group,
        defs,
        hasQuickSwitch,
        hasWaylandScreenshot,
        count: defs.length + (hasQuickSwitch ? 1 : 0) + (hasWaylandScreenshot ? 1 : 0),
      };
    }).filter((section) => section.count > 0);
  }, [matchesDefFilter, platformDefs, showQuickSwitchRow, showWaylandScreenshotRow]);

  const iconButtonClass = 'w-7 px-0';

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

  const renderShortcutRow = (def: AppShortcutDefinition) => {
    const setting = appShortcutSettings[def.id];
    const controlSetting =
      'pluginName' in def
        ? keyboardShortcutsSettings.shortcuts
        : def.hiddenInSettings
          ? keyboardShortcutsSettings.shortcuts
          : appShortcutSettings[def.id];
    const isRecording = recordingId === def.id;
    const customized = def.id in overrides;
    const combos = getAppShortcutCombos(def.id);
    const hasBinding = combos.length > 0;
    const deleteButton = (
      <Button
        data-setting-id={controlSetting.id}
        variant="secondary"
        tone="quiet"
        size="sm"
        type="button"
        disabled={!hasBinding}
        onClick={() => handleDeleteOne(def.id)}
        className={cn(iconButtonClass, !hasBinding && 'pointer-events-none')}
        aria-label={t('settings.shortcuts.deleteAria', { name: itemLabel(def) })}
      >
        <Trash2 size={15} aria-hidden />
      </Button>
    );
    const conflict = pendingConflict?.targetId === def.id ? pendingConflict : null;
    const rowError =
      error?.id === def.id
        ? error.message
        : combos.length > 0 && globalFailures.includes(def.id)
          ? t('settings.shortcuts.errors.globalOccupied')
          : null;
    const yieldedReason =
      !customized && combos.length === 0
        ? findYieldedAppShortcutReason(def.id, overrides, platform, voiceCombosForYield, linuxX11)
        : null;
    const yieldedMessage = yieldedReason
      ? yieldedReason.kind === 'voice'
        ? t('settings.shortcuts.yielded.voice')
        : t('settings.shortcuts.yielded.shortcut', {
            name: itemLabel(getAppShortcutDefinition(yieldedReason.ownerId)),
          })
      : null;

    return (
      <div
        id={setting?.targetId}
        key={def.id}
        className={cn('flex flex-col px-4 py-3', ROW_DIVIDER_CLASS)}
      >
        <div className="flex items-center gap-3">
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-1.5">
              <p className="truncate text-13 font-medium text-[var(--text-primary)]">
                {itemLabel(def)}
              </p>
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
            <p className="truncate text-12 leading-[1.4] text-[var(--text-secondary)]">
              {t(def.descriptionKey, { defaultValue: '' })}
            </p>
            {yieldedMessage && !isRecording && !conflict && !rowError && (
              <p className="text-11 leading-[1.4] text-[var(--text-tertiary)]">{yieldedMessage}</p>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {customized && !isRecording && def.rebindable && (
              <RestoreDefaultButton
                data-setting-id={controlSetting.id}
                label={t('settings.shortcuts.reset')}
                onClick={() => handleResetOne(def.id)}
              />
            )}

            {isRecording ? (
              <>
                <span
                  className={cn(
                    'inline-flex min-w-[96px] items-center justify-center rounded-[4px] border px-2.5 py-1 text-12 font-medium',
                    'border-[var(--focus-ring)] bg-[var(--surface-chip)] text-[var(--text-primary)]',
                  )}
                >
                  {t('settings.shortcuts.recording')}
                </span>
                <Button
                  data-settings-search-action="Cancel recording the keyboard shortcut"
                  variant="secondary"
                  size="sm"
                  compact
                  tone="quiet"
                  type="button"
                  onClick={() => setRecordingId(null)}
                >
                  {t('settings.shortcuts.cancel')}
                </Button>
              </>
            ) : !def.rebindable ? (
              <span
                className={cn(
                  'inline-flex min-w-[72px] items-center justify-center rounded-[4px] border px-2 py-1 text-12 font-medium',
                  'border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)] text-[var(--text-tertiary)]',
                )}
              >
                {combos.length === 0
                  ? t('settings.shortcuts.none')
                  : combos.map((c) => formatAppShortcutCombo(c, platform)).join(' / ')}
              </span>
            ) : (
              <>
                <Tip text={t('settings.shortcuts.clickToEdit')}>
                  <button
                    data-setting-id={controlSetting.id}
                    type="button"
                    onClick={() => {
                      beginShortcutAction();
                      setRecordingId(def.id);
                    }}
                    aria-label={t('settings.shortcuts.editAria', { name: itemLabel(def) })}
                    className={cn(
                      'inline-flex min-w-[76px] items-center justify-center rounded-[4px] px-2.5 py-1 text-12 font-medium transition-colors',
                      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                      hasBinding
                        ? 'border border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)] text-[var(--text-primary)] hover:border-[var(--focus-ring)]'
                        : 'border border-dashed border-[var(--border-default)] bg-transparent text-[var(--text-tertiary)] hover:border-[var(--text-secondary)] hover:text-[var(--text-primary)]',
                    )}
                  >
                    {hasBinding
                      ? combos.map((c) => formatAppShortcutCombo(c, platform)).join(' / ')
                      : t('settings.shortcuts.clickToSet')}
                  </button>
                </Tip>
                <Tip text={t(hasBinding ? 'settings.shortcuts.delete' : 'settings.shortcuts.none')}>
                  {hasBinding ? deleteButton : <span className="inline-flex">{deleteButton}</span>}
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
                onClick={() => {
                  beginShortcutAction();
                  setRecordingId(def.id);
                }}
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
    const rangeBadge =
      firstCombo && lastCombo
        ? `${formatAppShortcutCombo(firstCombo, platform)} – ${formatAppShortcutCombo(lastCombo, platform)}`
        : t('settings.shortcuts.none');
    const slotsToRender =
      searchTerms.length > 0 || filterMode !== 'all' ? matchedQuickSwitchDefs : quickSwitchDefs;

    return (
      <div
        id={keyboardShortcutsSettings.quickSwitchRange.targetId}
        className={cn('flex flex-col', ROW_DIVIDER_CLASS)}
      >
        <button
          data-setting-id={keyboardShortcutsSettings.quickSwitchRange.id}
          type="button"
          aria-expanded={quickSwitchOpen}
          onClick={() => setQuickSwitchExpanded((prev) => !prev)}
          className={cn(
            'flex w-full items-center gap-3 px-4 py-3 text-left transition-colors',
            'hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus-ring)]',
          )}
        >
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-13 font-medium text-[var(--text-primary)]">
              {t('settings.shortcuts.quickSwitchRange.label')}
            </span>
            <span className="truncate text-12 leading-[1.4] text-[var(--text-secondary)]">
              {t('settings.shortcuts.quickSwitchRange.description')}
            </span>
          </span>
          <Kbd className="shrink-0">{rangeBadge}</Kbd>
          {quickSwitchOpen ? (
            <ChevronDown size={15} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          ) : (
            <ChevronRight size={15} className="shrink-0 text-[var(--text-tertiary)]" aria-hidden />
          )}
        </button>

        {quickSwitchOpen && (
          <div className="grid grid-cols-1 gap-2 px-4 pb-3.5 pt-1 sm:grid-cols-3">
            {slotsToRender.map((slotDef) => {
              const slotNum =
                (SWITCH_SESSION_SHORTCUT_IDS as readonly AppShortcutId[]).indexOf(slotDef.id) + 1;
              const slotRecording = recordingId === slotDef.id;
              const slotCustomized = slotDef.id in overrides;
              const slotCombos = getAppShortcutCombos(slotDef.id);
              const slotError = error?.id === slotDef.id ? error.message : null;
              const slotConflict = pendingConflict?.targetId === slotDef.id ? pendingConflict : null;
              return (
                <div
                  key={slotDef.id}
                  id={`settings-shortcut-${slotDef.id}`}
                  className="flex flex-col gap-1.5 rounded-lg border border-[var(--settings-theme-card-border)] bg-[var(--surface-elevated)] px-2.5 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-12 font-medium text-[var(--text-secondary)]">
                      {t('settings.shortcuts.quickSwitchRange.slot', { index: slotNum })}
                    </span>
                    <div className="flex items-center gap-1">
                      {slotCustomized && !slotRecording && (
                        <RestoreDefaultButton
                          data-settings-search-action="Reset this quick task switch slot to default"
                          label={t('settings.shortcuts.reset')}
                          onClick={() => handleResetOne(slotDef.id)}
                        />
                      )}
                      {slotRecording ? (
                        <Button
                          data-settings-search-action="Cancel recording quick task switch slot"
                          variant="secondary"
                          tone="quiet"
                          size="xs"
                          compact
                          type="button"
                          onClick={() => setRecordingId(null)}
                        >
                          {t('settings.shortcuts.cancel')}
                        </Button>
                      ) : (
                        <>
                          <button
                            data-settings-search-action="Record a shortcut for this quick task switch slot"
                            type="button"
                            onClick={() => {
                              beginShortcutAction();
                              setRecordingId(slotDef.id);
                            }}
                            aria-label={t('settings.shortcuts.editAria', {
                              name: itemLabel(slotDef),
                            })}
                            className={cn(
                              'inline-flex min-w-[46px] items-center justify-center rounded-[4px] px-1.5 py-0.5 text-12 font-medium transition-colors',
                              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]',
                              slotCombos.length === 0
                                ? 'border border-dashed border-[var(--border-default)] text-[var(--text-tertiary)] hover:text-[var(--text-primary)]'
                                : 'border border-[var(--settings-theme-card-border)] bg-[var(--surface-chip)] text-[var(--text-primary)] hover:border-[var(--focus-ring)]',
                            )}
                          >
                            {slotCombos.length === 0
                              ? t('settings.shortcuts.none')
                              : formatAppShortcutCombo(slotCombos[0], platform)}
                          </button>
                          {slotCombos.length > 0 && (
                            <Button
                              data-settings-search-action="Clear this quick task switch slot binding"
                              variant="secondary"
                              tone="quiet"
                              size="xs"
                              type="button"
                              className="w-6 px-0"
                              onClick={() => handleDeleteOne(slotDef.id)}
                              aria-label={t('settings.shortcuts.deleteAria', {
                                name: itemLabel(slotDef),
                              })}
                            >
                              <Trash2 size={13} aria-hidden />
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  {slotRecording && (
                    <span className="text-11 text-[var(--text-secondary)]">
                      {t('settings.shortcuts.recording')}
                    </span>
                  )}
                  {slotError && !slotRecording && (
                    <span className="text-11 text-[var(--error-fg)]">{slotError}</span>
                  )}
                  {slotConflict && !slotRecording && (
                    <div className="flex flex-wrap items-center justify-between gap-1 rounded border border-[var(--border-default)] bg-[var(--warning-bg-soft)] px-2 py-1 text-11">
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
        )}
      </div>
    );
  };

  return (
    <SettingsSection
      variant="page"
      title={t('settings.shortcuts.title')}
      description={
        cheatsheetDisplay
          ? t('settings.shortcuts.subtitleWithCheatSheet', { shortcut: cheatsheetDisplay })
          : t('settings.shortcuts.subtitle')
      }
      action={
        hasAnyOverride && (
          <Button
            data-setting-id={keyboardShortcutsSettings.shortcuts.id}
            variant="secondary"
            size="sm"
            compact
            type="button"
            onClick={handleResetAll}
          >
            <RotateCcw size={14} aria-hidden />
            {t('settings.shortcuts.resetAll')}
          </Button>
        )
      }
    >
      {/* 硬件配件入口 */}
      <SettingsSection>
        {globalError && <span className="text-12 text-[var(--error-fg)]">{globalError}</span>}

        {VISIBLE_WORKLOUDER_MODELS.filter((model) => workLouderConnected[model]).map((model) => (
          <WorkLouderCodexEntry
            key={model}
            model={model}
            state={workLouderBoards[model].state}
            loading={workLouderBoards[model].loading}
            onOpen={() => openDevice(model, 'list')}
          />
        ))}
        {VISIBLE_GAMEPAD_FAMILIES.filter((family) => gamepadConnected[family]).map((family) => (
          <XboxGamepadEntry
            key={family}
            family={family}
            state={gamepads[family].state}
            loading={gamepads[family].loading}
            onOpen={() => openDevice(family, 'list')}
          />
        ))}
        <AccessoriesEntry onOpen={() => openHardwarePane('accessories')} />

        {/* 搜索 + 筛选工具条 */}
        <div className="flex flex-wrap items-center gap-2.5 pt-1">
          <div className="min-w-[200px] flex-1">
            <SearchInput
              surface="page"
              value={searchQuery}
              onChange={setSearchQuery}
              placeholder={t('settings.shortcuts.searchPlaceholder')}
              aria-label={t('settings.shortcuts.searchPlaceholder')}
              data-settings-search-action="Filter keyboard shortcuts by name or key combination"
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
      </SettingsSection>

      {/* 分组快捷键列表 */}
      {groupedSections.length === 0 ? (
        <SettingsCard>
          <SettingsBlock className="py-8 text-center text-13 text-[var(--text-secondary)]">
            {t('settings.shortcuts.emptyFilter')}
          </SettingsBlock>
        </SettingsCard>
      ) : (
        groupedSections.map((section) => (
          <SettingsSection
            key={section.group}
            title={t(`settings.shortcuts.groups.${section.group}`)}
            count={section.count}
          >
            <SettingsCard className="flex flex-col">
              {section.defs.map((def) => renderShortcutRow(def))}
              {section.hasWaylandScreenshot && (() => {
                const screenshotDef = getAppShortcutDefinition('region-screenshot');
                return (
                  <div
                    id={appShortcutSettings['region-screenshot']?.targetId}
                    key="region-screenshot-wayland"
                    className={cn('flex flex-col px-4 py-3', ROW_DIVIDER_CLASS)}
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
            </SettingsCard>
          </SettingsSection>
        ))
      )}

      {/* 终端兼容与相关输入 */}
      <SettingsSection title={t('settings.shortcuts.compatibility.title')}>
        <SettingsCard>
          <SettingsRow
            id={keyboardShortcutsSettings.terminalPreferCtrlShortcuts.targetId}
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
            id={keyboardShortcutsSettings.relatedVoiceInputShortcut.targetId}
            data-setting-id={keyboardShortcutsSettings.relatedVoiceInputShortcut.id}
            title={t('settings.shortcuts.compatibility.voiceInput.label')}
            hint={t('settings.shortcuts.compatibility.voiceInput.description')}
            value={t('settings.shortcuts.compatibility.goToSettings')}
            chevron
            disabled={!onSelectTab}
            onClick={onSelectTab ? () => onSelectTab('voice-input') : undefined}
          />
          <SettingsRow
            id={keyboardShortcutsSettings.relatedMessageSendShortcut.targetId}
            data-setting-id={keyboardShortcutsSettings.relatedMessageSendShortcut.id}
            title={t('settings.shortcuts.compatibility.messageSend.label')}
            hint={t('settings.shortcuts.compatibility.messageSend.description')}
            value={t('settings.shortcuts.compatibility.goToSettings')}
            chevron
            disabled={!onSelectTab}
            onClick={onSelectTab ? () => onSelectTab('general') : undefined}
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsSection>
  );
}
