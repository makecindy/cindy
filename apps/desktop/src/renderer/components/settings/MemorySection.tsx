import { personalizationDetailsSettings } from './PersonalizationDetails.settings-search';
import { bootstrapMemorySettingsFromMain, writeMakerMemorySettings } from '@/lib/memorySettingsStore';
import { useOptionalDataOwnerGeneration } from '@/contexts/AuthContext';
import { useAppSettingsRevision } from '@/hooks/useAppSettingsRevision';
/**
 * MemorySection — Settings → Personalization 下的 Memory 控制面板。
 * ---------------------------------------------------------------------------
 * Cindy 记忆开着时只显示 Cindy 一行: 它统一为所有 harness 管理记忆, Claude Code / Codex
 * 的原生记忆此时不生效, 对应的两行也不显示。关掉 Cindy 记忆后才显示那两行
 * (docs/product-rules/cindy-memory.md §6)。
 *
 * 数据流:
 *   - 加载: window.electronAPI.maker.memoryGet(agentKind) on mount + agent
 *           不支持时 (BaseAgent throw NotSupported) row 整行 disable
 *   - 切换: memorySet → 返回 effective + settings override state,
 *           'next-session' 时 toast 提示 "新会话生效"
 *   - 重置: 必走 useConfirmDialog 二次确认, 确认后 memoryReset → toast 反馈条目数
 *
 * 版式用 settings-rows 的分区/卡片/行, 每行左侧保留 agent 图标块。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Eraser, RefreshCw, Sparkles } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';

import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Spinner } from '@/components/ui/spinner';
import { Switch } from '@/components/ui/switch';
import { Tip } from '@/components/ui/tooltip';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import { ClaudeMark } from '@/components/icons/ClaudeMark';
import { CodexMark } from '@/components/icons/CodexMark';
import { createLogger } from '@/lib/logger';
import { useMemorySettings } from '@/hooks/useMemorySettings';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { MEMORY_ENTRIES_PANEL, MEMORY_ENTRIES_PARAMS } from './memoryEntriesRoute';

const log = createLogger('MemorySection');

type AgentKind = 'claude-code' | 'codex';

interface AgentDescriptor {
  kind: AgentKind;
  /** 本地化展示用的稳定 key 段，与 i18n 表 settings.memory.agents.<key>.* 对齐。
      品牌名 (Claude / Codex) 不翻译，由 i18n 表里的 label 字段提供。 */
  Mark: () => ReactNode;
}

const AGENTS: readonly AgentDescriptor[] = [
  {
    kind: 'claude-code',
    Mark: () => <ClaudeMark size={18} className="text-[var(--settings-section-title)]" />,
  },
  {
    kind: 'codex',
    Mark: () => <CodexMark size={18} className="text-[var(--settings-section-title)]" />,
  },
] as const;

interface MemorySlotState {
  /** undefined = 加载中; null = 不支持 (NotSupported / IPC 异常) */
  enabled: boolean | null | undefined;
  /** 防 toggle race —— 网络飞行时禁掉点击 */
  pending: boolean;
}

const INITIAL: MemorySlotState = { enabled: undefined, pending: false };

type MemoryTidyCadence = 'weekly' | 'biweekly' | 'monthly' | 'off';

interface MemoryTidyControl {
  cadence: MemoryTidyCadence;
  cadencePending: boolean;
  running: boolean;
  onCadenceChange: (next: MemoryTidyCadence) => Promise<void>;
  onRunNow: () => Promise<void>;
}

export function MemorySection() {
  const ownerGeneration = useOptionalDataOwnerGeneration();
  return <MemorySectionForOwner key={ownerGeneration} />;
}

function MemorySectionForOwner() {
  const settingsRevision = useAppSettingsRevision('memory');
  const { confirm } = useConfirmDialog();
  const { t } = useTranslation();
  const [, setSearchParams] = useSearchParams();
  const openEntries = useCallback(() => {
    setSearchParams(
      (current) => {
        const next = new URLSearchParams(current);
        next.set('tab', 'personalization');
        next.set('openPanel', MEMORY_ENTRIES_PANEL);
        next.delete('section');
        for (const key of MEMORY_ENTRIES_PARAMS) next.delete(key);
        return next;
      },
      { replace: true },
    );
  }, [setSearchParams]);
  // Cindy 记忆开着时, 下方 Claude Code / Codex 的原生记忆两行不渲染
  // (manager.enable() 在 maker-core 层会自动调 setMemory(false))。
  const { makerEnabled } = useMemorySettings();
  const [settingsCustomized, setSettingsCustomized] = useState(false);
  const [settingsRead, setSettingsRead] = useState<'loading' | 'ready' | 'pending' | 'failed'>('loading');
  const [settingsRetry, setSettingsRetry] = useState(0);
  const [tidyCadence, setTidyCadence] = useState<MemoryTidyCadence>('weekly');
  const [tidyCustomized, setTidyCustomized] = useState(false);
  const [tidyCadencePending, setTidyCadencePending] = useState(false);
  const [tidyRunning, setTidyRunning] = useState(false);
  const [slots, setSlots] = useState<Record<AgentKind, MemorySlotState>>({
    'claude-code': INITIAL,
    codex: INITIAL,
  });
  // pending 飞行中跳过 reload — 否则 toggle/reset 飞行期间 focus 触发 reload 会
  // 把用户刚改的乐观值或回滚状态覆盖掉。任一 slot pending 都跳过整轮 reload。
  const slotsRef = useRef(slots);
  slotsRef.current = slots;

  // 加载/刷新: 各 agent 独立, 一个失败不影响另一个 (Promise.allSettled)。
  // 触发时机:
  //   1. mount       — useEffect 首跑
  //   2. window focus — 兜底外部改动 (e.g. 用户手动删 ~/.claude/projects/*/memory/,
  //                     或另一个 desktop 实例改了 memory)。Settings tab 切换本身
  //                     已经走 conditional render → unmount/remount, 不需要这里管。
  //   3. Maker toggle — manager.enable() 联动调 setMemory(false) 后必须 reload,
  //                     否则下方 slots 显示 stale 旧值跟真实 agent state 不符
  const reloadSlots = useCallback(async () => {
    if (Object.values(slotsRef.current).some((s) => s.pending)) return;
    const results = await Promise.allSettled(
      AGENTS.map((a) => window.electronAPI.maker.memoryGet(a.kind)),
    );
    setSlots((prev) => {
      if (Object.values(prev).some((s) => s.pending)) return prev;
      const next = { ...prev };
      AGENTS.forEach((a, i) => {
        const r = results[i];
        if (r.status === 'fulfilled') {
          next[a.kind] = { enabled: r.value.enabled, pending: false };
        } else {
          log.warn(`memoryGet(${a.kind}) failed`, r.reason);
          next[a.kind] = { enabled: null, pending: false };
        }
      });
      return next;
    });
  }, []);

  useEffect(() => {
    void reloadSlots();
    void window.electronAPI.maker.memoryTidyStatus?.()
      .then((status) => {
        setTidyCadence(status.cadence);
        setTidyCustomized(Boolean(status.isCustomCadence));
        setTidyRunning(status.running);
      })
      .catch(() => undefined);
    const onFocus = () => void reloadSlots();
    window.addEventListener('focus', onFocus);
    return () => {
      window.removeEventListener('focus', onFocus);
    };
  }, [reloadSlots, settingsRevision]);

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI.maker.memoryGetSettingsState().then(settings => {
      if (cancelled) return;
      setSettingsCustomized(settings.isCustomized);
      setSettingsRead(settings.legacyMigrationPending ? 'pending' : 'ready');
    }).catch(() => {
      if (!cancelled) setSettingsRead('failed');
    });
    return () => { cancelled = true; };
  }, [settingsRevision, settingsRetry]);

  // If a background tidy was already running when Settings opened, poll status until it finishes
  // (or the component unmounts) so the cadence selector and button re-enable promptly.
  useEffect(() => {
    if (!tidyRunning) return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void window.electronAPI.maker.memoryTidyStatus?.()
        .then((status) => {
          if (cancelled) return;
          setTidyCadence(status.cadence);
          setTidyCustomized(Boolean(status.isCustomCadence));
          if (!status.running) setTidyRunning(false);
        })
        .catch(() => {
          if (!cancelled) setTidyRunning(false);
        });
    }, 3000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [tidyRunning]);

  const handleTidyCadenceChange = useCallback(async (next: MemoryTidyCadence) => {
    setTidyCadencePending(true);
    try {
      const status = await window.electronAPI.maker.memoryTidySetCadence(next);
      setTidyCadence(status.cadence);
      setTidyCustomized(Boolean(status.isCustomCadence));
      toast.success(t('settings.memory.tidy.toast.cadenceSaved'));
    } catch (err) {
      log.warn('memoryTidySetCadence failed', err);
      toast.error(err instanceof Error ? err.message : t('settings.memory.tidy.toast.cadenceFailed'));
    } finally {
      setTidyCadencePending(false);
    }
  }, [t]);

  const handleTidyRunNow = useCallback(async () => {
    setTidyRunning(true);
    try {
      const result = await window.electronAPI.maker.memoryTidyRun();
      if (result.outcome === 'updated') {
        toast.success(t('settings.memory.tidy.toast.updated', { count: result.touchedBots.length }));
      } else if (result.outcome === 'idle') {
        toast.success(t('settings.memory.tidy.toast.idle'));
      } else if (result.outcome === 'skipped') {
        toast.success(t('settings.memory.tidy.toast.skipped'));
      } else {
        toast.error(result.summary || t('settings.memory.tidy.toast.failed'));
      }
    } catch (err) {
      log.warn('memoryTidyRun failed', err);
      toast.error(err instanceof Error ? err.message : t('settings.memory.tidy.toast.failed'));
    } finally {
      setTidyRunning(false);
    }
  }, [t]);

  const handleResetSettings = useCallback(async () => {
    setMakerTogglePending(true);
    try {
      const settings = await writeMakerMemorySettings(
        () => window.electronAPI.maker.memoryResetSettings(), result => result.maker,
      );
      setSettingsCustomized(settings.isCustomized);
      if (window.electronAPI.maker.memoryTidySetCadence) {
        const tidyStatus = await window.electronAPI.maker.memoryTidySetCadence(null);
        setTidyCadence(tidyStatus.cadence);
        setTidyCustomized(Boolean(tidyStatus.isCustomCadence));
      }
      await reloadSlots();
      // codexRestartDeferred: Codex 正忙时设置已生效, 只是存活会话要等任务结束后
      // 才换到新状态 — 信息性后缀, 不用 warning (同 per-agent 'next-session' 语义)。
      const suffix = settings.codexRestartDeferred
        ? t('settings.memory.maker.toast.deferredSuffix')
        : '';
      toast.success(`${t('settings.defaults.restored')}${suffix}`);
    } catch (err) {
      log.warn('memoryResetSettings failed', err);
      toast.error(err instanceof Error ? err.message : t('settings.defaults.restoreFailed'));
    } finally {
      setMakerTogglePending(false);
    }
  }, [reloadSlots, t]);

  const handleToggle = useCallback(
    async (kind: AgentKind, next: boolean, label: string) => {
      setSlots((prev) => ({ ...prev, [kind]: { enabled: prev[kind].enabled, pending: true } }));
      try {
        const result = await window.electronAPI.maker.memorySet(kind, next);
        setSlots((prev) => ({ ...prev, [kind]: { enabled: next, pending: false } }));
        setSettingsCustomized(result.isCustomized);
        // 操作本身成功 → success(绿). next-session 只是信息性后缀, 不用 warning ——
        // 警告色会让用户误以为出错。文案 suffix 已经把 "新会话生效" 说清楚了。
        const suffix =
          result.effective === 'next-session' ? t('settings.memory.agent.toast.takesEffectSuffix') : '';
        const baseKey = next
          ? 'settings.memory.agent.toast.enabled'
          : 'settings.memory.agent.toast.disabled';
        toast.success(`${t(baseKey, { label })}${suffix}`);
      } catch (err) {
        log.warn(`memorySet(${kind}) failed`, err);
        toast.error(
          err instanceof Error ? err.message : t('settings.memory.agent.toast.toggleFailed'),
        );
        setSlots((prev) => ({ ...prev, [kind]: { ...prev[kind], pending: false } }));
      }
    },
    [t],
  );

  // Maker toggle: 先 await IPC (manager.enable/disable + 联动 setMemory(false)),
  // 成功后更新 store + reload native slots (避免显示 stale 旧值)。
  const [makerTogglePending, setMakerTogglePending] = useState(false);
  const handleMakerToggle = useCallback(
    async (next: boolean) => {
      // 乐观更新: 立即翻 toggle 视觉, 让用户感觉跟手 (IPC 内部调用几乎不会失败)
      setMakerTogglePending(true);
      try {
        const result = await writeMakerMemorySettings(
          () => window.electronAPI.maker.makerMemorySetEnabled(next), () => next, next,
        );
        setSettingsCustomized(result.isCustomized);
        // enable 时联动调过 setMemory(false) → 下方 slots 真实 state 已变, 必须 reload
        // disable 不动 native, 但仍 reload 一次保证 UI 跟实际对齐 (零成本兜底)
        await reloadSlots();
        // codexRestartDeferred: Codex 正忙, 存活会话等任务结束后自动换新状态。
        // 操作本身成功 → success(绿) + 信息性后缀, 同 per-agent 'next-session' 处理。
        const suffix = result.codexRestartDeferred
          ? t('settings.memory.maker.toast.deferredSuffix')
          : '';
        toast.success(
          `${t(next ? 'settings.memory.maker.toast.enabled' : 'settings.memory.maker.toast.disabled')}${suffix}`,
        );
      } catch (err) {
        log.warn('makerMemorySetEnabled failed', err);
        toast.error(
          err instanceof Error ? err.message : t('settings.memory.maker.toast.toggleFailed'),
        );
      } finally {
        setMakerTogglePending(false);
      }
    },
    [reloadSlots, t],
  );

  // Maker Memory 整库重置 — 删 <userData>/maker-memory/ 全部 workdir 目录,
  // 不论当前 makerEnabled 值 (即使关着也能清, 跟 native reset 同语义)。
  const [makerResetPending, setMakerResetPending] = useState(false);
  const handleMakerReset = useCallback(async () => {
    const ok = await confirm({
      title: t('settings.memory.maker.resetConfirm.title'),
      description: t('settings.memory.maker.resetConfirm.description'),
      confirmText: t('settings.memory.maker.resetConfirm.confirm'),
      cancelText: t('settings.memory.maker.resetConfirm.cancel'),
    });
    if (!ok) return;
    setMakerResetPending(true);
    try {
      const result = await window.electronAPI.maker.makerMemoryReset();
      toast.success(t('settings.memory.maker.toast.resetSuccess', { count: result.removedCount }));
    } catch (err) {
      log.warn('makerMemoryReset failed', err);
      toast.error(
        err instanceof Error ? err.message : t('settings.memory.maker.toast.resetFailed'),
      );
    } finally {
      setMakerResetPending(false);
    }
  }, [confirm, t]);

  const handleReset = useCallback(
    async (kind: AgentKind, label: string) => {
      // Reset 全局 (跨 cwd) 删, 必须二次确认。文案显示真实 agent 品牌名 + 强调 "all"。
      const ok = await confirm({
        title: t('settings.memory.agent.resetConfirm.title', { label }),
        description: t('settings.memory.agent.resetConfirm.description', { label }),
        confirmText: t('settings.memory.agent.resetConfirm.confirm'),
        cancelText: t('settings.memory.agent.resetConfirm.cancel'),
      });
      if (!ok) return;
      setSlots((prev) => ({ ...prev, [kind]: { ...prev[kind], pending: true } }));
      try {
        const result = await window.electronAPI.maker.memoryReset(kind);
        setSlots((prev) => ({ ...prev, [kind]: { ...prev[kind], pending: false } }));
        // removedEntries 子类按需提供 (Codex 留 undefined), 缺省时给通用 fallback。
        if (typeof result.removedEntries === 'number') {
          toast.success(
            t('settings.memory.agent.toast.resetSuccess', {
              label,
              count: result.removedEntries,
            }),
          );
        } else {
          toast.success(t('settings.memory.agent.toast.resetSuccessGeneric', { label }));
        }
      } catch (err) {
        log.warn(`memoryReset(${kind}) failed`, err);
        toast.error(
          err instanceof Error ? err.message : t('settings.memory.agent.toast.resetFailed'),
        );
        setSlots((prev) => ({ ...prev, [kind]: { ...prev[kind], pending: false } }));
      }
    },
    [confirm, t],
  );

  if (settingsRead !== 'ready') {
    return (
      <SettingsSection title={t('settings.memory.title')}>
        <SettingsCard>
          <SettingsRow
            title={settingsRead === 'failed' ? t('cloudSettings.readFailed')
              : settingsRead === 'pending' ? t('settings.memory.migrationPending') : t('cloudSettings.loading')}
            trailing={settingsRead !== 'loading' && <Button size="sm" data-settings-search-action="retry loading memory settings" onClick={() => {
              setSettingsRead('loading');
              void bootstrapMemorySettingsFromMain().then(() => setSettingsRetry(value => value + 1));
            }}>{t('commonUi.retry')}</Button>}
          />
        </SettingsCard>
      </SettingsSection>
    );
  }
  return (
    <MemorySectionView
      openEntries={openEntries}
      settingsCustomized={settingsCustomized || tidyCustomized}
      makerEnabled={makerEnabled}
      makerTogglePending={makerTogglePending}
      makerResetPending={makerResetPending}
      slots={slots}
      handleResetSettings={handleResetSettings}
      handleMakerToggle={handleMakerToggle}
      handleMakerReset={handleMakerReset}
      handleToggle={handleToggle}
      handleReset={handleReset}
      tidyControl={{
        cadence: tidyCadence,
        cadencePending: tidyCadencePending,
        running: tidyRunning,
        onCadenceChange: handleTidyCadenceChange,
        onRunNow: handleTidyRunNow,
      }}
    />
  );
}

/** Shared native view. Local and cloud controllers provide the same state/actions. */
export function MemorySectionView({
  settingsCustomized,
  makerEnabled,
  makerTogglePending,
  makerResetPending,
  slots,
  handleResetSettings,
  handleMakerToggle,
  handleMakerReset,
  handleToggle,
  handleReset,
  openEntries,
  agentRows = true,
  headingStatus,
  tidyControl,
}: {
  settingsCustomized: boolean;
  makerEnabled: boolean;
  makerTogglePending: boolean;
  makerResetPending: boolean;
  slots: Record<AgentKind, MemorySlotState>;
  handleResetSettings: () => Promise<void>;
  handleMakerToggle: (next: boolean) => Promise<void>;
  handleMakerReset: (() => Promise<void>) | undefined;
  handleToggle: (kind: AgentKind, next: boolean, label: string) => Promise<void>;
  handleReset: ((kind: AgentKind, label: string) => Promise<void>) | undefined;
  /** The per-agent rows under the Cindy memory switch. Their saved values are unaffected. */
  agentRows?: boolean;
  openEntries?: () => void;
  /** Cloud settings: a group that could not be read says so here, in place of the heading's action. */
  headingStatus?: ReactNode;
  /** Local-only unified memory & skill tidying cadence and manual trigger. */
  tidyControl?: MemoryTidyControl;
}) {
  const { t } = useTranslation();
  const tidyCadenceOptions = useMemo(() => ([
    { value: 'weekly', label: t('settings.memory.tidy.cadences.weekly') },
    { value: 'biweekly', label: t('settings.memory.tidy.cadences.biweekly') },
    { value: 'monthly', label: t('settings.memory.tidy.cadences.monthly') },
    { value: 'off', label: t('settings.memory.tidy.cadences.off') },
  ]), [t]);

  return (
    <SettingsSection
      title={t('settings.memory.title')}
      description={t('settings.memory.description')}
      action={
        headingStatus ?? <DefaultOverrideControls
          isCustomized={settingsCustomized}
          disabled={makerTogglePending}
          onReset={() => void handleResetSettings()}
        />
      }
    >
      <SettingsCard>
        {/* Cindy 记忆一行恒在; 关闭后下方才出现 Claude Code / Codex 的原生记忆两行 */}
        <SettingsRow
          lead={
            <span
              className={cn(
                'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                'bg-[var(--settings-input-bg)]',
              )}
            >
              <Sparkles size={18} className="text-[var(--settings-section-title)]" />
            </span>
          }
          title={t(personalizationDetailsSettings.memoryMakerLabel.titleKey)}
          hint={t(personalizationDetailsSettings.memoryMakerLabel.descriptionKey)}
          trailing={
            <div className="flex items-center gap-2">
              {openEntries && <Button data-setting-id={personalizationDetailsSettings.memoryEntriesTitle.id}
                variant="secondary"
                size="sm"
                type="button"
                onClick={openEntries}
              >
                {t('settings.memory.entries.open')}
              </Button>}
              <Switch data-setting-id={personalizationDetailsSettings.memoryMakerLabel.id}
                checked={makerEnabled}
                disabled={makerResetPending || makerTogglePending}
                onCheckedChange={(v) => void handleMakerToggle(v)}
                aria-label={t('settings.memory.maker.toggleAria')}
              />
              {/* Clearing memories is irreversible (CONTROLS decision 4): danger icon Button + Tip. */}
              {handleMakerReset && (
                <Tip text={t('settings.memory.maker.resetAria')}>
                  <Button data-setting-id={personalizationDetailsSettings.memoryMakerLabel.id}
                    variant="secondary"
                    tone="danger"
                    size="sm"
                    type="button"
                    className="w-7 px-0"
                    onClick={() => void handleMakerReset()}
                    disabled={makerResetPending || makerTogglePending}
                    aria-label={t('settings.memory.maker.resetAria')}
                  >
                    <Eraser size={15} aria-hidden />
                  </Button>
                </Tip>
              )}
            </div>
          }
        />

        {agentRows && !makerEnabled && AGENTS.map((agent) => {
          const slot = slots[agent.kind];
          const supported = slot.enabled !== null;
          const loading = slot.enabled === undefined;
          const checked = slot.enabled === true;
          const disabled = !supported || slot.pending || loading;
          // Agent label/description 来自 i18n 表 (品牌名 Claude / Codex 也走 i18n
          // —— 各语种都保留品牌原文，只方便统一管理)。
          const definition = agent.kind === 'claude-code' ? personalizationDetailsSettings.memoryAgentsClaudeCodeLabel : personalizationDetailsSettings.memoryAgentsCodexLabel;
          const label = t(definition.titleKey);
          const description = t(definition.descriptionKey);
          return (
            <SettingsRow
              key={agent.kind}
              lead={
                <span
                  className={cn(
                    'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                    'bg-[var(--settings-input-bg)]',
                  )}
                >
                  <agent.Mark />
                </span>
              }
              title={label}
              hint={description}
              trailing={
                <div className="flex items-center gap-2">
                  <Switch data-setting-id={definition.id}
                    checked={checked}
                    disabled={disabled}
                    onCheckedChange={(v) => void handleToggle(agent.kind, v, label)}
                    aria-label={t('settings.memory.agent.toggleAria', { label })}
                  />
                  {handleReset && (
                    <Tip text={t('settings.memory.agent.resetAria', { label })}>
                      <Button data-settings-search-action="Restore the selected memory preference"
                        variant="secondary"
                        tone="danger"
                        size="sm"
                        type="button"
                        className="w-7 px-0"
                        onClick={() => void handleReset(agent.kind, label)}
                        disabled={disabled}
                        aria-label={t('settings.memory.agent.resetAria', { label })}
                      >
                        <Eraser size={15} aria-hidden />
                      </Button>
                    </Tip>
                  )}
                </div>
              }
            />
          );
        })}

        {tidyControl && (
          <SettingsRow
            lead={
              <span
                className={cn(
                  'flex h-9 w-9 shrink-0 items-center justify-center rounded-lg',
                  'bg-[var(--settings-input-bg)]',
                )}
              >
                <RefreshCw size={17} className="text-[var(--settings-section-title)]" aria-hidden />
              </span>
            }
            title={t(personalizationDetailsSettings.memoryTidyLabel.titleKey)}
            hint={t(personalizationDetailsSettings.memoryTidyLabel.descriptionKey)}
            wrap
            trailing={
              <div className="flex items-center gap-2">
                <Select
                  data-setting-id={personalizationDetailsSettings.memoryTidyLabel.id}
                  label={t('settings.memory.tidy.cadenceLabel')}
                  value={tidyControl.cadence}
                  options={tidyCadenceOptions}
                  width="sm"
                  disabled={tidyControl.cadencePending || tidyControl.running}
                  onValueChange={(value) => void tidyControl.onCadenceChange(value as MemoryTidyCadence)}
                />
                <Button
                  data-settings-search-action="Run global memory and skill tidying now"
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={tidyControl.running || tidyControl.cadencePending}
                  onClick={() => void tidyControl.onRunNow()}
                >
                  {tidyControl.running ? <Spinner size={14} /> : null}
                  {t(tidyControl.running ? 'settings.memory.tidy.running' : 'settings.memory.tidy.runNow')}
                </Button>
              </div>
            }
          />
        )}
      </SettingsCard>
    </SettingsSection>
  );
}
