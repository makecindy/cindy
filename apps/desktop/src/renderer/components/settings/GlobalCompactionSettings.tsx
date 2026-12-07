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

const COMMIT_DEBOUNCE_MS = 300;

type GlobalCompactionState = { pct: number; source: 'global' | 'default' };
type Draft = {
  pct: number | null;
  revision: number;
  owner: ReturnType<typeof getDataOwnerGeneration>;
};
type PendingCommit = Draft & { timer: ReturnType<typeof setTimeout> };

export function GlobalCompactionSettings() {
  const { t } = useTranslation();
  const key = 'settings.providers.globalCompaction';
  const setting = useSettingDefinition(providersSettings.globalCompaction);
  const [state, setState] = useState<GlobalCompactionState | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const mounted = useRef(false);
  const pending = useRef<PendingCommit | null>(null);
  const lastWriteAt = useRef(0);
  const editRevision = useRef(0);
  const readRevision = useRef(0);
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
      const next = await window.electronAPI?.maker?.getGlobalModelCompaction?.();
      if (
        mounted.current
        && next
        && isDataOwnerGenerationCurrent(owner)
        && request === readRevision.current
        && editAtStart === editRevision.current
      ) setState(next);
    } catch (error) {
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
        await reload(commit.owner, commit.revision);
      } else if (
        mounted.current
        && isDataOwnerGenerationCurrent(commit.owner)
        && !draftRef.current
        && !pending.current
      ) {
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
    const unsubscribeProviders = window.electronAPI?.maker?.onProvidersChanged?.(() => {
      if (pending.current) return;
      void reload();
    });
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
      lastWriteAt.current = Date.now();
      void write(commitDraft);
      return;
    }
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
          <span className="w-[52px] shrink-0 text-center text-13 font-medium leading-none tabular-nums text-[var(--text-primary)]">
            {value}%
          </span>
        </div>
      </SettingsField>
    </SettingsCard>
  );
}
