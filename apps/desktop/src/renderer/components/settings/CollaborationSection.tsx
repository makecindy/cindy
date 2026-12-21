import { collaborationSettings } from './CollaborationSection.settings-search';

import { useState, useEffect, useId, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { DEFAULT_ORCA_COLLABORATION_SETTINGS, type OrcaCollaborationSettings, type OrcaRemoteWorkerDefault } from '@cindy/maker-shared/orca-team';
import { RemoteWorkerModelField } from './RemoteWorkerModelField';
import { toast } from '@/lib/toast';
import { SettingsCard, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { SettingsTextInput } from './SettingsTextInput';

interface CollaborationSettings extends OrcaCollaborationSettings {
  isCustomized?: boolean;
}

type WorkerLimitKey = 'workerSoftLimit' | 'workerHardLimit';
type CollaborationSettingKey = WorkerLimitKey | 'workerIdleReleaseMinutes';

function WorkerLimitInput({ id, setting, settings, persist, resetControls }: {
  id: string;
  setting: WorkerLimitKey;
  settings: CollaborationSettings;
  persist: (key: WorkerLimitKey, value: number) => void;
  resetControls: React.RefObject<HTMLDivElement | null>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const min = setting === 'workerSoftLimit' ? 1 : settings.workerSoftLimit;
  const max = setting === 'workerSoftLimit' ? settings.workerHardLimit : 20;
  const commit = (raw: number) => {
    setDraft(null);
    if (!Number.isInteger(raw) || raw <= 0) return;
    const value = Math.max(min, Math.min(max, raw));
    if (value !== settings[setting]) persist(setting, value);
  };

  return (
    <SettingsTextInput
      data-setting-id={collaborationSettings[setting].id}
      id={id}
      aria-describedby={`${id}-hint`}
      type="number"
      min={min}
      max={max}
      value={draft ?? String(settings[setting])}
      onChange={(text) => {
        const raw = Number(text);
        const canAppendDigit = raw * 10 <= max;
        if (!Number.isInteger(raw) || raw < min || canAppendDigit) setDraft(text);
        else commit(raw);
      }}
      onBlur={(event) => {
        if (resetControls.current?.contains(event.relatedTarget)) setDraft(null);
        else if (draft !== null) commit(Number(draft));
      }}
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Enter') event.currentTarget.blur();
        if (event.key === 'Escape' && draft !== null) {
          event.stopPropagation();
          setDraft(null);
        }
      }}
      size="md"
      className="w-24 shrink-0"
    />
  );
}

export function CollaborationSection() {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<CollaborationSettings | null>(null);
  const revision = useRef(0);

  useEffect(() => {
    let current = true;
    void window.electronAPI.localDb.orcaWorkflows
      .getCollaborationSettings?.()
      .then((s) => {
        const c = s as CollaborationSettings;
        if (current && c && typeof c.workerSoftLimit === 'number') setSettings(c);
      })
      .catch(() => {
        if (current) setSettings({ ...DEFAULT_ORCA_COLLABORATION_SETTINGS });
      });
    return () => {
      current = false;
      revision.current++;
    };
  }, []);

  const persist = (key: CollaborationSettingKey, value: number) => {
    const request = ++revision.current;
    setSettings((prev) => (prev ? { ...prev, [key]: value, isCustomized: true } : prev));
    void window.electronAPI.localDb.orcaWorkflows
      .setCollaborationSetting?.(key, value)
      .then((next) => {
        if (request === revision.current) setSettings(next as CollaborationSettings);
      })
      .catch(async () => {
        if (request !== revision.current) return;
        toast.error(t('localAgent.saveFailed'));
        const saved = await window.electronAPI.localDb.orcaWorkflows.getCollaborationSettings()
          .catch(() => settings);
        if (request === revision.current) setSettings(saved as CollaborationSettings);
      });
  };

  if (!settings) {
    return (
      <div className="py-8 text-center text-13 text-[var(--text-tertiary)]">
        {t('settings.collaboration.loading')}
      </div>
    );
  }

  return (
    <CollaborationSectionView
      settings={settings}
      persist={persist}
      modelField={
        <RemoteWorkerModelField
          value={settings.remoteWorkerModel}
          onChange={async (choice: OrcaRemoteWorkerDefault | null) => {
            const request = ++revision.current;
            try {
              const next = await window.electronAPI.localDb.orcaWorkflows.setCollaborationSetting('remoteWorkerModel', choice);
              if (request === revision.current) setSettings(next as CollaborationSettings);
              return true;
            } catch {
              toast.error(t('localAgent.saveFailed'));
              return false;
            }
          }}
        />
      }
      reset={() => {
        const request = ++revision.current;
        void window.electronAPI.localDb.orcaWorkflows
          .resetCollaborationSettings?.()
          .then((next) => {
            if (request !== revision.current) return;
            setSettings(next as CollaborationSettings);
            toast.success(t('settings.defaults.restored'));
          })
          .catch(() => toast.error(t('settings.defaults.restoreFailed')));
      }}
    />
  );
}

export function CollaborationSectionView({
  settings,
  persist,
  reset,
  headingStatus,
  modelField,
}: {
  settings: CollaborationSettings;
  persist: (key: CollaborationSettingKey, value: number) => void;
  reset: () => void;
  headingStatus?: React.ReactNode;
  modelField?: React.ReactNode;
}) {
  const { t } = useTranslation();
  const idPrefix = useId();
  const resetControls = useRef<HTMLDivElement>(null);

  return (
    <SettingsSection
      title={t('settings.collaboration.title')}
      action={
        headingStatus ??
        <div ref={resetControls} className="flex min-h-[30px] items-center">
          <DefaultOverrideControls
            isCustomized={Boolean(settings.isCustomized)}
            onReset={reset}
          />
        </div>
      }
    >
      <SettingsCard>
        {modelField && <SettingsRow
          title={<span id={collaborationSettings.remoteWorkerModel.targetId}>{t(collaborationSettings.remoteWorkerModel.titleKey)}</span>}
          hint={t(collaborationSettings.remoteWorkerModel.descriptionKey)}
          wrap
          trailing={modelField}
        />}
        <SettingsRow
          title={
            <label id={collaborationSettings.workerSoftLimit.targetId} htmlFor={`${idPrefix}-soft`}>
              {t(collaborationSettings.workerSoftLimit.titleKey)}
            </label>
          }
          hint={<span id={`${idPrefix}-soft-hint`}>{t(collaborationSettings.workerSoftLimit.descriptionKey)}</span>}
          trailing={
            <WorkerLimitInput
              id={`${idPrefix}-soft`}
              setting="workerSoftLimit"
              settings={settings}
              persist={persist}
              resetControls={resetControls}
            />
          }
        />

        <SettingsRow
          title={
            <label id={collaborationSettings.workerHardLimit.targetId} htmlFor={`${idPrefix}-hard`}>
              {t(collaborationSettings.workerHardLimit.titleKey)}
            </label>
          }
          hint={<span id={`${idPrefix}-hard-hint`}>{t(collaborationSettings.workerHardLimit.descriptionKey)}</span>}
          trailing={
            <WorkerLimitInput
              id={`${idPrefix}-hard`}
              setting="workerHardLimit"
              settings={settings}
              persist={persist}
              resetControls={resetControls}
            />
          }
        />

        <SettingsRow
          title={
            <label id={collaborationSettings.idleRelease.targetId} htmlFor={`${idPrefix}-idle`}>
              {t(collaborationSettings.idleRelease.titleKey)}
            </label>
          }
          hint={<span id={`${idPrefix}-idle-hint`}>{t(collaborationSettings.idleRelease.descriptionKey)}</span>}
          trailing={
            <SettingsTextInput data-setting-id={collaborationSettings.idleRelease.id}
              id={`${idPrefix}-idle`}
              aria-describedby={`${idPrefix}-idle-hint`}
              type="number"
              min={0}
              max={120}
              value={String(settings.workerIdleReleaseMinutes)}
              onChange={(text) => {
                const raw = Number(text);
                const v = Math.max(0, Math.min(120, Number.isFinite(raw) ? Math.trunc(raw) : 0));
                persist('workerIdleReleaseMinutes', v);
              }}
              size="md"
              className="w-24 shrink-0"
            />
          }
        />
      </SettingsCard>
    </SettingsSection>
  );
}
