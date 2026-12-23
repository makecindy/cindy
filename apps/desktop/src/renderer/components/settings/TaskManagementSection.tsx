import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '@/contexts/AuthContext';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import { Select } from '@/components/ui/select';
import { Input } from '@/components/ui/input';
import { FormField } from '@/components/ui/form-field';
import { ErrorNotice } from '@/components/ui/error-notice';
import {
  SettingsBlock,
  SettingsCard,
  SettingsRow,
  SettingsSection,
} from '@/components/ui/settings-rows';
import { toast } from '@/lib/toast';
import { DEFAULT_TASK_ARCHIVE_SETTINGS, type TaskArchivePreview, type TaskArchiveSettings } from '../../../shared/taskManagement';
import { taskManagementSettings } from './TaskManagement.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { ResetGroupButton } from '@/components/ui/reset-buttons';

function ArchivePreview({ days }: { days: number }) {
  const { t } = useTranslation();
  const [result, setResult] = useState<TaskArchivePreview | 'loading' | 'error'>();
  const preview = async () => {
    setResult('loading');
    try {
      setResult(await window.electronAPI.taskManagement.preview(days));
    } catch {
      setResult('error');
    }
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        variant="secondary"
        size="sm"
        data-settings-search-action="Preview archive and retained task counts for the selected idle period"
        disabled={result === 'loading'}
        onClick={() => void preview()}
      >
        {t('taskManagement.preview')}
      </Button>
      <span role="status" className="text-12 text-[var(--text-secondary)]">
        {result === 'loading' && t('taskManagement.loading')}
        {result === 'error' && t('taskManagement.loadFailed')}
        {typeof result === 'object' && (
          <span className="flex flex-wrap gap-2">
            <span>{t('taskManagement.candidateCount', { count: result.candidateCount })}</span>
            <span>{t('taskManagement.keptCount', { count: result.keptCount })}</span>
          </span>
        )}
      </span>
    </div>
  );
}

export function TaskManagementSection() {
  const { t } = useTranslation();
  const { dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration } = useAuth();
  const enabledField = useSettingDefinition(taskManagementSettings.enabled);
  const daysField = useSettingDefinition(taskManagementSettings.days);
  const [settings, setSettings] = useState<TaskArchiveSettings | null>(null);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState(false);
  const [custom, setCustom] = useState(false);
  const [daysText, setDaysText] = useState('7');
  const generation = useRef(0);
  const savePending = useRef(false);
  const value = Number(daysText);
  const invalid = custom && (!Number.isInteger(value) || value < 1 || value > 365);

  useEffect(() => {
    const owner = ++generation.current;
    setSettings(null);
    setError(false);
    setSaving(false);
    setCustom(false);
    savePending.current = false;
    if (!dataOwnerId) return;
    const load = async () => {
      try {
        const result = await window.electronAPI.taskManagement.read();
        if (owner !== generation.current) return;
        setSettings(result);
        setError(false);
        setDaysText(String(result.days));
        setCustom(![7, 14, 30].includes(result.days));
      } catch {
        if (owner === generation.current) setError(true);
      }
    };
    void load();
    const off = window.electronAPI.taskManagement.onChanged(() => void load());
    return () => {
      generation.current++;
      off();
    };
  }, [dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration]);

  const save = async (patch: Partial<TaskArchiveSettings> | null) => {
    if (savePending.current || !dataOwnerId) return;
    const owner = generation.current;
    savePending.current = true;
    setSaving(true);
    try {
      const stamp = { ownerId: dataOwnerId, ownerGeneration: dataOwnerGeneration };
      const result =
        patch === null
          ? await window.electronAPI.taskManagement.reset(stamp)
          : await window.electronAPI.taskManagement.update(patch, stamp);
      if (owner !== generation.current) return;
      setSettings(result);
      if (patch === null) {
        setDaysText(String(result.days));
        setCustom(false);
      }
    } catch {
      if (owner === generation.current) toast.error(t('taskManagement.saveFailed'));
    } finally {
      if (owner === generation.current) {
        savePending.current = false;
        setSaving(false);
      }
    }
  };
  const isCustomized = Boolean(
    settings &&
      (settings.enabled !== DEFAULT_TASK_ARCHIVE_SETTINGS.enabled ||
        settings.days !== DEFAULT_TASK_ARCHIVE_SETTINGS.days),
  );
  return (
    <SettingsSection
      id={taskManagementSettings.page.targetId}
      aria-label={t(taskManagementSettings.page.titleKey)}
      title={t(taskManagementSettings.page.titleKey)}
      description={t(taskManagementSettings.page.descriptionKey)}
      action={
        isCustomized ? (
          <ResetGroupButton
            disabled={saving || !settings}
            data-settings-search-action="Reset task archive preferences to defaults"
            onClick={() => void save(null)}
            label={t('taskManagement.reset')}
          />
        ) : undefined
      }
    >
      {error && <ErrorNotice message={t('taskManagement.loadFailed')} />}
      {!error && !settings && (
        <p className="text-13 text-[var(--text-secondary)]">{t('taskManagement.loading')}</p>
      )}
      <SettingsCard>
        <SettingsRow
          {...enabledField.anchorProps}
          wrap
          title={enabledField.title}
          hint={enabledField.description}
          trailing={
            <div {...daysField.anchorProps} className="flex min-w-0 max-w-full flex-col gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <Select
                  {...daysField.controlProps}
                  label={daysField.title}
                  width="sm"
                  disabled={!settings || saving}
                  value={custom ? 'custom' : String(settings?.days ?? 7)}
                  options={daysField.options}
                  onValueChange={(choice) => {
                    if (choice === 'custom') {
                      setCustom(true);
                      return;
                    }
                    setCustom(false);
                    setDaysText(choice);
                    void save({ days: Number(choice) });
                  }}
                />
                <Switch
                  {...enabledField.controlProps}
                  aria-label={enabledField.title}
                  checked={settings?.enabled ?? false}
                  disabled={!settings || saving || (invalid && !settings.enabled)}
                  onCheckedChange={(enabled) => void save({ enabled })}
                />
              </div>
              {custom && (
                <FormField
                  label={t('taskManagement.customDays')}
                  error={invalid ? t('taskManagement.invalidDays') : undefined}
                >
                  {(control) => (
                    <Input
                      {...control}
                      {...daysField.controlProps}
                      type="number"
                      min={1}
                      max={365}
                      step={1}
                      inputMode="numeric"
                      value={daysText}
                      disabled={saving}
                      onChange={setDaysText}
                      onBlur={() => {
                        if (!invalid && value !== settings?.days) void save({ days: value });
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter') event.currentTarget.blur();
                      }}
                    />
                  )}
                </FormField>
              )}
            </div>
          }
        />
        <SettingsBlock>
          <p className="text-12 text-[var(--text-secondary)]">{t('taskManagement.archiveHint')}</p>
          {settings?.enabled && !saving && !error && !invalid && value === settings.days && (
            <ArchivePreview key={JSON.stringify([dataOwnerId, dataOwnerGeneration, dataOwnerRecoveryEpoch, value])} days={value} />
          )}
        </SettingsBlock>
      </SettingsCard>
    </SettingsSection>
  );
}
