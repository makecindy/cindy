import { collaborationSettings } from './CollaborationSection.settings-search';

import { useState, useEffect, useId } from 'react';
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

type CollaborationSettingKey = 'workerSoftLimit' | 'workerHardLimit' | 'workerIdleReleaseMinutes';

function WorkerLimitInput({
  value,
  min,
  max,
  onCommit,
  ...inputProps
}: {
  value: number;
  min: number;
  max: number;
  onCommit: (value: number) => void;
} & Omit<React.ComponentProps<typeof SettingsTextInput>, 'value' | 'onChange' | 'type' | 'min' | 'max'>) {
  const [incomplete, setIncomplete] = useState<string>();
  const finish = () => {
    if (incomplete && value !== min) onCommit(min);
    setIncomplete(undefined);
  };

  return (
    <SettingsTextInput
      {...inputProps}
      type="number"
      min={min}
      max={max}
      value={incomplete ?? String(value)}
      onChange={(text) => {
        const next = Math.trunc(Number(text));
        if (text === '' || (incomplete !== undefined && next < min)) {
          setIncomplete(text);
          return;
        }
        setIncomplete(undefined);
        onCommit(Math.max(min, Math.min(max, next)));
      }}
      onBlur={finish}
      onKeyDown={(event) => {
        if (incomplete === undefined) return;
        if (event.key === 'Enter') {
          event.preventDefault();
          finish();
        } else if (event.key === 'Escape') {
          event.stopPropagation();
          setIncomplete(undefined);
        }
      }}
    />
  );
}

export function CollaborationSection() {
  const { t } = useTranslation();
  const [settings, setSettings] = useState<CollaborationSettings | null>(null);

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
    return () => { current = false; };
  }, []);

  const persist = (key: CollaborationSettingKey, value: number) => {
    setSettings((prev) => (prev ? { ...prev, [key]: value, isCustomized: true } : prev));
    void window.electronAPI.localDb.orcaWorkflows
      .setCollaborationSetting?.(key, value)
      .then((next) => setSettings(next as CollaborationSettings))
      .catch(() => {});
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
            try {
              const next = await window.electronAPI.localDb.orcaWorkflows.setCollaborationSetting('remoteWorkerModel', choice);
              setSettings(next as CollaborationSettings);
              return true;
            } catch {
              toast.error(t('localAgent.saveFailed'));
              return false;
            }
          }}
        />
      }
      reset={() => {
        void window.electronAPI.localDb.orcaWorkflows
          .resetCollaborationSettings?.()
          .then((next) => {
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

  return (
    <SettingsSection
      title={t('settings.collaboration.title')}
      action={
        headingStatus ??
        <div className="flex min-h-[30px] items-center">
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
            <WorkerLimitInput data-setting-id={collaborationSettings.workerSoftLimit.id}
              id={`${idPrefix}-soft`}
              aria-describedby={`${idPrefix}-soft-hint`}
              value={settings.workerSoftLimit}
              min={1}
              max={settings.workerHardLimit}
              onCommit={(value) => persist('workerSoftLimit', value)}
              size="md"
              className="w-24 shrink-0"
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
            <WorkerLimitInput data-setting-id={collaborationSettings.workerHardLimit.id}
              id={`${idPrefix}-hard`}
              aria-describedby={`${idPrefix}-hard-hint`}
              value={settings.workerHardLimit}
              min={settings.workerSoftLimit}
              max={20}
              onCommit={(value) => persist('workerHardLimit', value)}
              size="md"
              className="w-24 shrink-0"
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
