import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { createLogger } from '@/lib/logger';
import { toast } from '@/lib/toast';
import { Slider } from '@/components/ui/slider';
import { Badge } from '@/components/ui/badge';
import { SettingsCard, SettingsField } from '@/components/ui/settings-rows';
import {
  MAX_GLOBAL_COMPACTION_PCT,
  MIN_MODEL_COMPACTION_PCT,
} from '../../../shared/modelContextLimit';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { providersSettings } from './ProvidersSection.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

const log = createLogger('GlobalCompactionSettings');

/** 连续提交（键盘连按）的合并窗口：一次按键风暴最多落一次盘。 */
const COMMIT_DEBOUNCE_MS = 300;

type GlobalCompactionState = { pct: number; source: 'global' | 'default' };
type Draft = {
  pct: number | null;
  revision: number;
  owner: ReturnType<typeof getDataOwnerGeneration>;
};
type PendingCommit = Draft & { timer: ReturnType<typeof setTimeout> };

/**
 * 设置 → 模型供应商页顶部的「全局自动压缩比例」(#12517)。
 *
 * 所有未单独设置比例的模型都继承这个值；单个模型的覆盖仍在其高级设置里，
 * 恢复（传 null）回到内置默认 90。写入只属于本机：另一台电脑的供应商页
 * 读不到它的全局值，这一行在远程页不渲染（由调用方按页面来源 gate）。
 */
export function GlobalCompactionSettings() {
  const { t } = useTranslation();
  const key = 'settings.providers.globalCompaction';
  // 设置搜索索引：滑杆本体是设置控件，必须挂 controlProps（可被搜索命中并聚焦）。
  const setting = useSettingDefinition(providersSettings.globalCompaction);
  const [state, setState] = useState<GlobalCompactionState | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const mounted = useRef(false);
  const pending = useRef<PendingCommit | null>(null);
  const lastWriteAt = useRef(0);
  const editRevision = useRef(0);
  const readRevision = useRef(0);
  // 取消手势后，共享 Slider 会回放一次按下前的值；这一次不是新预览。
  const cancelling = useRef(false);
  const value = draft?.pct ?? state?.pct ?? null;

  const clearDraft = useCallback((revision?: number) => {
    if (revision !== undefined && draftRef.current?.revision !== revision) return;
    draftRef.current = null;
    setDraft(null);
  }, []);

  const reload = useCallback(async (
    owner = getDataOwnerGeneration(),
    editAtStart = editRevision.current,
  ) => {
    const request = ++readRevision.current;
    try {
      // 旧 preload 没有这条读取通道（可选调用）：整体不渲染，而不是拿兜底数字造控件。
      const next = await window.electronAPI?.maker?.getGlobalModelCompaction?.();
      if (
        mounted.current
        && next
        && isDataOwnerGenerationCurrent(owner)
        && request === readRevision.current
        && editAtStart === editRevision.current
      ) setState(next);
    } catch (error) {
      // 读取失败不渲染（没有可靠值就没有控件），与预算档位卡同一判断。
      log.warn('getGlobalModelCompaction failed', error);
    }
  }, []);

  const write = useCallback(async (commit: Draft) => {
    if (!isDataOwnerGenerationCurrent(commit.owner)) {
      if (draftRef.current?.revision === commit.revision) clearDraft(commit.revision);
      return;
    }
    try {
      await window.electronAPI?.maker?.setGlobalModelCompaction?.(commit.pct, {
        dataOwnerId: commit.owner.dataOwnerId,
        ownerGeneration: commit.owner.generation,
      });
      if (
        mounted.current
        && isDataOwnerGenerationCurrent(commit.owner)
        && editRevision.current === commit.revision
      ) {
        clearDraft(commit.revision);
        // set 只回执成败：落盘值（90 会被归一成默认）以重读为准。
        await reload(commit.owner, commit.revision);
      } else if (
        mounted.current
        && isDataOwnerGenerationCurrent(commit.owner)
        && !draftRef.current
        && !pending.current
      ) {
        // 较早的在途写入虽然不能接管新草稿，但它可能已落盘；刷新权威值，
        // 避免新草稿取消后界面继续显示旧比例。
        await reload(commit.owner);
      }
    } catch (error) {
      log.warn('setGlobalModelCompaction failed', error);
      if (
        mounted.current
        && isDataOwnerGenerationCurrent(commit.owner)
        && editRevision.current === commit.revision
      ) {
        toast.error(t(`${key}.saveFailed`));
        clearDraft(commit.revision);
        await reload(commit.owner, commit.revision);
      } else if (
        mounted.current
        && isDataOwnerGenerationCurrent(commit.owner)
        && !draftRef.current
        && !pending.current
      ) {
        await reload(commit.owner);
      }
    }
  }, [clearDraft, key, reload, t]);

  const cancelPending = useCallback(() => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  }, []);

  useEffect(() => {
    mounted.current = true;
    void reload();
    // 另一个窗口改了全局值（写入后 main 侧刷新供应商目录）→ 这里跟着重读。
    const unsubscribeProviders = window.electronAPI?.maker?.onProvidersChanged?.(() => {
      if (pending.current) return;
      void reload();
    });
    // 数据归属变化时丢弃旧账号的预览/尾部提交，并清掉旧账号显示值。
    const unsubscribeOwner = subscribeDataOwnerGeneration(() => {
      cancelPending();
      editRevision.current += 1;
      draftRef.current = null;
      setDraft(null);
      setState(null);
      lastWriteAt.current = 0;
      void reload(getDataOwnerGeneration(), editRevision.current);
    });
    return () => {
      mounted.current = false;
      unsubscribeProviders?.();
      unsubscribeOwner();
      cancelPending();
      editRevision.current += 1;
    };
  }, [cancelPending, reload]);

  const updateDraft = (pct: number): Draft => {
    // A later drag supersedes an unsubmitted keyboard tail from an earlier edit.
    cancelPending();
    const next = { pct, revision: ++editRevision.current, owner: getDataOwnerGeneration() };
    draftRef.current = next;
    setDraft(next);
    return next;
  };

  const commit = (pct: number) => {
    const currentDraft = draftRef.current;
    const commitDraft = currentDraft?.pct === pct
      ? currentDraft
      : updateDraft(pct);
    const since = Date.now() - lastWriteAt.current;
    cancelPending();
    if (since >= COMMIT_DEBOUNCE_MS) {
      // 距上次写入够久：立刻落盘（拖拽只有一次提交，不该让人等窗口）。
      lastWriteAt.current = Date.now();
      void write(commitDraft);
      return;
    }
    // 窗口内的连续提交（键盘连按）：合并成窗口末尾的一次写入。
    const pendingCommit: PendingCommit = {
      ...commitDraft,
      timer: setTimeout(() => {
        pending.current = null;
        lastWriteAt.current = Date.now();
        if (!isDataOwnerGenerationCurrent(pendingCommit.owner)) {
          clearDraft(pendingCommit.revision);
          return;
        }
        void write(pendingCommit);
      }, COMMIT_DEBOUNCE_MS - since),
    };
    pending.current = pendingCommit;
  };

  const restoreDefault = () => {
    cancelPending();
    const revision = ++editRevision.current;
    draftRef.current = null;
    setDraft(null);
    lastWriteAt.current = Date.now();
    void write({ pct: null, revision, owner: getDataOwnerGeneration() });
  };

  if (!state || value === null) return null;
  const customized = state.source === 'global';
  return (
    <SettingsCard {...setting.anchorProps} className="shrink-0" data-global-compaction>
      <SettingsField
        title={
          <>
            {t(`${key}.title`)}
            <Badge className="ml-2 align-middle">
              {customized ? t('settings.defaults.customizedBadge') : t(`${key}.defaultBadge`)}
            </Badge>
          </>
        }
        hint={t(`${key}.hint`)}
        action={
          <DefaultOverrideControls
            isCustomized={customized}
            alwaysVisible
            showCustomizedBadge={false}
            label={t(`${key}.restoreAria`)}
            onReset={restoreDefault}
          />
        }
      >
        <div className="mt-1 flex items-center gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-1.5">
            <Slider
              {...setting.controlProps}
              value={[value]}
              min={MIN_MODEL_COMPACTION_PCT}
              max={MAX_GLOBAL_COMPACTION_PCT}
              step={1}
              onValueCancel={() => {
                // 取消：预览作废，界面跟住落盘值。
                cancelling.current = true;
                cancelPending();
                editRevision.current += 1;
                clearDraft();
                void reload();
              }}
              onValueChange={(next: number[]) => {
                const pct = next[0];
                if (typeof pct !== 'number') return;
                if (cancelling.current) {
                  // 取消回放：共享 Slider 把按下前的值再发一次，丢弃它。
                  cancelling.current = false;
                  return;
                }
                updateDraft(pct);
              }}
              onValueCommit={(next: number[]) => {
                const pct = next[0];
                if (typeof pct === 'number') commit(pct);
              }}
              aria-label={t(`${key}.sliderAria`)}
            />
            <div className="flex items-center justify-between text-11 leading-none text-[var(--text-tertiary)]">
              <span>{MIN_MODEL_COMPACTION_PCT}%</span>
              <span>{MAX_GLOBAL_COMPACTION_PCT}%</span>
            </div>
          </div>
          {/* 定宽数值块：50%–90% 数字位数相同，滑杆不会随数值长短跳动。 */}
          <span className="w-[52px] shrink-0 text-center text-13 font-medium leading-none tabular-nums text-[var(--text-primary)]">
            {value}%
          </span>
        </div>
      </SettingsField>
    </SettingsCard>
  );
}
