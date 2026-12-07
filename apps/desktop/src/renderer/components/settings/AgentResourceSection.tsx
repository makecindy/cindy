import { agentResourceSettings } from './AgentResourceSection.settings-search';
import { useAppSettingsRevision } from '@/hooks/useAppSettingsRevision';

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SegmentedControl } from '@/components/ui/segmented-control';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';

import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { toast } from '@/lib/toast';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { SettingsTextInput } from './SettingsTextInput';

type Wire = AgentResourceSettingsWire;
type SettingKey = 'maxConcurrentCommands' | 'processPriority' | 'capToolchainThreads';

type PresetId = 'full' | 'balanced' | 'background';

const MAX_CONCURRENT_CAP = 64;

const PRESET_HINT_KEYS = ['full', 'balanced', 'background', 'custom'] as const;

function balancedConcurrency(): number {
  const cores =
    typeof navigator !== 'undefined' && navigator.hardwareConcurrency
      ? navigator.hardwareConcurrency
      : 8;
  return Math.min(MAX_CONCURRENT_CAP, Math.max(2, Math.ceil(cores / 2)));
}

function presetValues(id: PresetId): Pick<Wire, SettingKey> {
  switch (id) {
    case 'full':
      return { maxConcurrentCommands: 0, processPriority: 'normal', capToolchainThreads: false };
    case 'balanced':
      return {
        maxConcurrentCommands: balancedConcurrency(),
        processPriority: 'low',
        capToolchainThreads: true,
      };
    case 'background':
      return { maxConcurrentCommands: 2, processPriority: 'lowest', capToolchainThreads: true };
  }
}

function matchPreset(s: Pick<Wire, SettingKey>): PresetId | null {
  for (const id of ['full', 'balanced', 'background'] as const) {
    const p = presetValues(id);
    if (
      s.maxConcurrentCommands === p.maxConcurrentCommands &&
      s.processPriority === p.processPriority &&
      s.capToolchainThreads === p.capToolchainThreads
    ) {
      return id;
    }
  }
  return null;
}

export function AgentResourceSection() {
  const settingsRevision = useAppSettingsRevision('agent-resources');
  const { t } = useTranslation();
  const [settings, setSettings] = useState<Wire | null>(null);
  const [applyingPreset, setApplyingPreset] = useState(false);
  const [maxDraft, setMaxDraft] = useState<string | null>(null);
  const writeSeqRef = useRef(0);

  const applyServerState = (next: Wire) => {
    writeSeqRef.current += 1;
    setSettings(next);
  };

  useEffect(() => {
    void window.electronAPI.maker
      .agentResourceSettingsGet()
      .then((s) => {
        if (s && typeof s.maxConcurrentCommands === 'number') setSettings(s);
      })
      .catch(() => {
        setSettings({
          maxConcurrentCommands: 0,
          processPriority: 'normal',
          capToolchainThreads: false,
          isCustomized: false,
          customizedKeys: [],
          defaults: {
            maxConcurrentCommands: 0,
            processPriority: 'normal',
            capToolchainThreads: false,
          },
        });
      });
  }, [settingsRevision]);

  const activePreset = useMemo(() => (settings ? matchPreset(settings) : null), [settings]);

  const refetchAuthoritative = () => {
    const seqAtIssue = writeSeqRef.current;
    void window.electronAPI.maker
      .agentResourceSettingsGet()
      .then((s) => {
        if (writeSeqRef.current === seqAtIssue) setSettings(s);
      })
      .catch(() => {});
  };

  const persist = (key: SettingKey, value: number | string | boolean) => {
    if (applyingPreset) return;
    setSettings((prev) => (prev ? { ...prev, [key]: value, isCustomized: true } : prev));
    void window.electronAPI.maker
      .agentResourceSettingsSet(key, value)
      .then((next) => applyServerState(next))
      .catch(() => {
        toast.error(t('settings.agentResource.saveFailed'));
        refetchAuthoritative();
      });
  };

  const applyPreset = async (id: PresetId) => {
    if (applyingPreset) return;
    setApplyingPreset(true);
    setMaxDraft(null);
    const values = presetValues(id);
    setSettings((prev) => (prev ? { ...prev, ...values } : prev));
    try {
      await window.electronAPI.maker.agentResourceSettingsSet(
        'maxConcurrentCommands',
        values.maxConcurrentCommands,
      );
      await window.electronAPI.maker.agentResourceSettingsSet(
        'processPriority',
        values.processPriority,
      );
      const next = await window.electronAPI.maker.agentResourceSettingsSet(
        'capToolchainThreads',
        values.capToolchainThreads,
      );
      applyServerState(next);
    } catch {
      toast.error(t('settings.agentResource.saveFailed'));
      refetchAuthoritative();
    } finally {
      setApplyingPreset(false);
    }
  };

  if (!settings) return null;

  return (
    <AgentResourceSectionView
      settings={settings}
      activePreset={activePreset}
      applyingPreset={applyingPreset}
      applyPreset={applyPreset}
      maxDraft={maxDraft}
      setMaxDraft={setMaxDraft}
      persist={persist}
      reset={() => {
        if (applyingPreset) return;
        void window.electronAPI.maker
          .agentResourceSettingsReset()
          .then((next) => {
            applyServerState(next);
            toast.success(t('settings.defaults.restored'));
          })
          .catch(() => toast.error(t('settings.defaults.restoreFailed')));
      }}
    />
  );
}

export function AgentResourceSectionView({
  settings,
  activePreset,
  applyingPreset,
  applyPreset,
  maxDraft,
  setMaxDraft,
  persist,
  reset,
  headingStatus,
}: {
  settings: Wire;
  activePreset: PresetId | null;
  applyingPreset: boolean;
  applyPreset: (id: PresetId) => Promise<void>;
  maxDraft: string | null;
  setMaxDraft: (value: string | null) => void;
  persist: (key: SettingKey, value: number | string | boolean) => void;
  reset: () => void;
  headingStatus?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const maxInputId = useId();

  return (
    <SettingsSection
      title={t('settings.agentResource.title')}
      action={
        headingStatus ??
        <div className="flex min-h-[30px] items-center">
          <DefaultOverrideControls
            isCustomized={Boolean(settings.isCustomized)}
            disabled={applyingPreset}
            onReset={reset}
          />
        </div>
      }
    >
      <p className="text-12 leading-[1.45] text-[var(--settings-section-desc)]">
        {t('settings.agentResource.description')}
      </p>

      <SettingsCard>
        <SettingsRow
          className="cindy-segmented-row"
          title={<span id={agentResourceSettings.preset.targetId}>{t(agentResourceSettings.preset.titleKey)}</span>}
          hint={
            <span className="grid">
              {PRESET_HINT_KEYS.map((key) => {
                const shown = (activePreset ?? 'custom') === key;
                return (
                  <span
                    key={key}
                    data-preset-hint={key}
                    aria-hidden={!shown || undefined}
                    className={cn('col-start-1 row-start-1', !shown && 'invisible')}
                  >
                    {t(`settings.agentResource.presetHints.${key}`)}
                  </span>
                );
              })}
            </span>
          }
          trailing={
            <SegmentedControl data-setting-id={agentResourceSettings.preset.id}
              aria-label={t(agentResourceSettings.preset.titleKey)}
              value={activePreset}
              onValueChange={(id) => void applyPreset(id)}
              options={agentResourceSettings.preset.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
              disabled={applyingPreset}
            />
          }
        />

        <SettingsRow
          title={
            <label id={agentResourceSettings.maxConcurrent.targetId} htmlFor={maxInputId}>
              {t(agentResourceSettings.maxConcurrent.titleKey)}
            </label>
          }
          hint={<span id={`${maxInputId}-hint`}>{t(agentResourceSettings.maxConcurrent.descriptionKey)}</span>}
          trailing={
            <SettingsTextInput data-setting-id={agentResourceSettings.maxConcurrent.id}
              id={maxInputId}
              aria-describedby={`${maxInputId}-hint`}
              type="number"
              min={0}
              max={MAX_CONCURRENT_CAP}
              disabled={applyingPreset}
              value={maxDraft ?? String(settings.maxConcurrentCommands)}
              onChange={setMaxDraft}
              onBlur={() => {
                const text = (maxDraft ?? '').trim();
                setMaxDraft(null);
                if (!/^\d+$/.test(text)) return;
                const raw = Number(text);
                if (raw > MAX_CONCURRENT_CAP) return;
                if (raw === settings.maxConcurrentCommands) return;
                persist('maxConcurrentCommands', raw);
              }}
              size="md"
              className="w-24 shrink-0"
            />
          }
        />

        <SettingsRow
          className="cindy-segmented-row"
          title={<span id={agentResourceSettings.priority.targetId}>{t(agentResourceSettings.priority.titleKey)}</span>}
          hint={t(agentResourceSettings.priority.descriptionKey)}
          trailing={
            <SegmentedControl data-setting-id={agentResourceSettings.priority.id}
              aria-label={t(agentResourceSettings.priority.titleKey)}
              value={settings.processPriority}
              onValueChange={(tier) => persist('processPriority', tier)}
              options={agentResourceSettings.priority.options.map(({ value, labelKey }) => ({ value, label: t(labelKey) }))}
              disabled={applyingPreset}
            />
          }
        />

        <SettingsRow
          title={<span id={agentResourceSettings.capThreads.targetId}>{t(agentResourceSettings.capThreads.titleKey)}</span>}
          hint={t(agentResourceSettings.capThreads.descriptionKey)}
          trailing={
            <Switch data-setting-id={agentResourceSettings.capThreads.id}
              checked={settings.capToolchainThreads}
              disabled={applyingPreset}
              onCheckedChange={(next) => persist('capToolchainThreads', next)}
              aria-label={t(agentResourceSettings.capThreads.titleKey)}
            />
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}
