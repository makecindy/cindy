import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { useModelCompactionSource } from '@/hooks/useModelCompactionSource';
import { Slider } from '@/components/ui/slider';
import {
  MAX_MODEL_COMPACTION_PCT,
  MIN_MODEL_COMPACTION_PCT,
  type ModelContextLimitView,
} from '../../../shared/modelContextLimit';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { providersSettings } from './ProvidersSection.settings-search';
import { useSettingDefinition } from './useSettingDefinition';

const COMMIT_DEBOUNCE_MS = 300;

export function ModelCompactionSettings({
  policy,
  disabled,
  onChange,
}: {
  policy: NonNullable<ModelContextLimitView['compaction']>;
  disabled: boolean;
  onChange: (pct: number | null) => Promise<void>;
}) {
  const { t } = useTranslation();
  const key = 'settings.providers.models.advanced.compaction';
  const source = useModelCompactionSource(policy);
  const setting = useSettingDefinition(providersSettings.modelCompaction);
  const [draft, setDraft] = useState<number | null>(null);
  const pending = useRef<{
    pct: number;
    owner: ReturnType<typeof getDataOwnerGeneration>;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const writing = useRef<{ seq: number; pct: number } | null>(null);
  const writeSeq = useRef(0);
  const lastWriteAt = useRef(0);
  const cancelling = useRef(false);
  const value = draft ?? policy.pct;

  useEffect(() => {
    setDraft((current) =>
      current !== null && (pending.current?.pct === current || writing.current?.pct === current)
        ? current
        : null,
    );
  }, [policy.pct, policy.isCustomized]);

  useEffect(
    () => () => {
      if (pending.current) clearTimeout(pending.current.timer);
      pending.current = null;
      setDraft(null);
    },
    [onChange],
  );

  const write = async (pct: number) => {
    const seq = ++writeSeq.current;
    writing.current = { seq, pct };
    lastWriteAt.current = Date.now();
    await onChange(pct);
    if (writing.current?.seq === seq) {
      writing.current = null;
      setDraft((current) => (current === pct ? null : current));
    }
  };
  const commit = (pct: number) => {
    const since = Date.now() - lastWriteAt.current;
    if (pending.current) clearTimeout(pending.current.timer);
    if (since >= COMMIT_DEBOUNCE_MS) {
      pending.current = null;
      void write(pct);
      return;
    }
    const owner = getDataOwnerGeneration();
    pending.current = {
      pct,
      owner,
      timer: setTimeout(() => {
        pending.current = null;
        if (!isDataOwnerGenerationCurrent(owner)) return;
        void write(pct);
      }, COMMIT_DEBOUNCE_MS - since),
    };
  };
  const restoreDefault = () => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    setDraft(null);
    void onChange(null);
  };
  return (
    <details
      className="mt-3 border-t border-[var(--settings-theme-card-border)] pt-3"
      data-model-compaction
    >
      <summary className="cursor-pointer text-12 font-medium text-[var(--text-secondary)]">
        {t(`${key}.title`)}
        {source !== null && (
          <span className="ml-2 inline-flex items-center rounded-full bg-[var(--surface-chip)] px-2 py-0.5 align-middle text-11 font-medium leading-none text-[var(--text-secondary)]">
            {policy.isCustomized
              ? t('settings.defaults.customizedBadge')
              : source === 'global'
                ? t(`${key}.inheritedBadge`, { pct: policy.pct })
                : t(`${key}.defaultBadge`)}
          </span>
        )}
      </summary>
      <p className="mt-2 text-12 leading-relaxed text-[var(--text-secondary)]">
        {t(`${key}.hint`)}
      </p>
      <div className="mt-2 flex items-center gap-[14px]">
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <Slider
            {...setting.controlProps}
            value={[value]}
            min={MIN_MODEL_COMPACTION_PCT}
            max={MAX_MODEL_COMPACTION_PCT}
            step={1}
            disabled={disabled}
            onValueCancel={() => {
              cancelling.current = true;
              setDraft(null);
            }}
            onValueChange={(next: number[]) => {
              const pct = next[0];
              if (typeof pct !== 'number') return;
              if (cancelling.current) {
                cancelling.current = false;
                return;
              }
              setDraft(pct);
            }}
            onValueCommit={(next: number[]) => {
              const pct = next[0];
              if (typeof pct === 'number') commit(pct);
            }}
            aria-label={t(`${key}.sliderAria`)}
          />
          <div className="flex items-center justify-between text-11 leading-none text-[var(--text-tertiary)]">
            <span>{MIN_MODEL_COMPACTION_PCT}%</span>
            <span>{MAX_MODEL_COMPACTION_PCT}%</span>
          </div>
        </div>
        <span className="w-[52px] shrink-0 text-center text-13 font-medium leading-none tabular-nums text-[var(--text-primary)]">
          {value}%
        </span>
        <DefaultOverrideControls
          isCustomized={policy.isCustomized}
          disabled={disabled}
          alwaysVisible
          showCustomizedBadge={false}
          label={t(`${key}.restoreAria`)}
          onReset={restoreDefault}
        />
      </div>
      <p className="mt-2 text-11 leading-relaxed text-[var(--text-secondary)]">
        {t(`${key}.timing`)}
      </p>
    </details>
  );
}
