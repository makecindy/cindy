import { useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
} from '@/contexts/dataOwnerGeneration';
import { Slider } from '@/components/ui/slider';
import { SETTINGS_HINT } from '@/components/ui/settings-rows';
import {
  CODEX_MAX_COMPACTION_PCT,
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
  includesCodex,
  disabled,
  onChange,
}: {
  policy: NonNullable<ModelContextLimitView['compaction']>;
  includesCodex: boolean;
  disabled: boolean;
  onChange: (pct: number | null) => Promise<void>;
}) {
  const { t } = useTranslation();
  const key = 'settings.providers.models.advanced.compaction';
  const hintId = useId();
  const label = t(`${key}.sliderAria`);
  const setting = useSettingDefinition(providersSettings.modelCompaction);
  const [draft, setDraft] = useState<number | null>(null);
  const pending = useRef<{
    pct: number;
    save: () => void;
    timer: ReturnType<typeof setTimeout>;
  } | null>(null);
  const writing = useRef<{ seq: number; pct: number } | null>(null);
  const savedPct = useRef<number | null>(null);
  const [settledSeq, setSettledSeq] = useState(0);
  const writeSeq = useRef(0);
  const lastWriteAt = useRef(0);
  const cancelling = useRef(false);
  const value = draft ?? policy.pct;
  const customized = policy.isCustomized || draft !== null;
  const displayValue = customized
    ? `${value}%`
    : t(`${key}.nativeValue`);

  useEffect(() => {
    setDraft((current) =>
      current !== null && (pending.current?.pct === current || writing.current?.pct === current)
        ? current
        : null,
    );
  }, [policy.pct, policy.isCustomized]);

  useEffect(() => {
    savedPct.current = policy.isCustomized ? policy.pct : null;
  }, [policy.pct, policy.isCustomized]);

  useEffect(() => {
    if (writing.current?.seq === settledSeq) writing.current = null;
  }, [settledSeq]);

  useEffect(
    () => () => {
      const queued = pending.current;
      if (queued) {
        clearTimeout(queued.timer);
        if (queued.pct !== (writing.current?.pct ?? savedPct.current)) queued.save();
      }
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
      setSettledSeq(seq);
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
    const save = () => {
      pending.current = null;
      if (!isDataOwnerGenerationCurrent(owner)) return;
      void write(pct);
    };
    pending.current = { pct, save, timer: setTimeout(save, COMMIT_DEBOUNCE_MS - since) };
  };
  const restoreDefault = () => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
    writing.current = null;
    savedPct.current = null;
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
        <span className="ml-2 inline-flex items-center rounded-full bg-[var(--surface-chip)] px-2 py-0.5 align-middle text-11 font-medium leading-none text-[var(--text-secondary)]">
          {policy.isCustomized ? t('settings.defaults.customizedBadge') : t(`${key}.defaultBadge`)}
        </span>
      </summary>
      <div className="mt-2.5 space-y-2">
        <div className="flex items-center justify-between gap-2 text-12">
          <span className="min-w-0 text-[var(--settings-section-sublabel)]">{label}</span>
          <div className="flex shrink-0 items-center gap-2">
            <span className="whitespace-nowrap text-12 font-medium tabular-nums text-[var(--text-primary)]">
              {displayValue}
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
        </div>
        <p id={hintId} className={SETTINGS_HINT}>
          {includesCodex && customized && value > CODEX_MAX_COMPACTION_PCT
            ? t(`${key}.codexCeiling`, { max: CODEX_MAX_COMPACTION_PCT })
            : t(`${key}.hint`)}
        </p>
        <div className="pt-0.5">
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
            onPointerUp={() => {
              if (!policy.isCustomized && draft === policy.pct) commit(draft);
            }}
            onValueCommit={(next: number[]) => {
              const pct = next[0];
              if (typeof pct === 'number') commit(pct);
            }}
            aria-label={label}
            aria-describedby={hintId}
          />
          <div
            aria-hidden="true"
            className="mt-1 flex justify-between text-11 tabular-nums text-[var(--text-tertiary)]"
          >
            <span>{`${MIN_MODEL_COMPACTION_PCT}%`}</span>
            <span>{`${MAX_MODEL_COMPACTION_PCT}%`}</span>
          </div>
        </div>
      </div>
      <p className="mt-2 text-11 leading-relaxed text-[var(--text-secondary)]">
        {t(`${key}.timing`)}
      </p>
    </details>
  );
}
