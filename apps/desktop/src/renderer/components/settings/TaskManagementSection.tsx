import { useCallback, useEffect, useRef, useState } from 'react';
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
import {
  DEFAULT_TASK_ARCHIVE_SETTINGS,
  type TaskArchiveOwner,
  type TaskArchivePreview,
  type TaskArchiveSettings,
} from '../../../shared/taskManagement';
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

type SettingsWrite = { days: number } | { enabled: boolean } | null;
type WriteKind = 'days' | 'switch' | 'reset';

interface ToggleIntent {
  enabled: boolean;
}

interface SettingsScope {
  stamp: TaskArchiveOwner;
  writing: WriteKind | null;
  saved: TaskArchiveSettings | null;
  intent: ToggleIntent | null;
  hasDaysDraft: boolean;
  readVersion: number;
  needsReload: boolean;
  load: () => Promise<void>;
}

export function TaskManagementSection() {
  const { t } = useTranslation();
  const { dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration } = useAuth();
  const enabledField = useSettingDefinition(taskManagementSettings.enabled);
  const daysField = useSettingDefinition(taskManagementSettings.days);
  const [settings, setSettings] = useState<TaskArchiveSettings | null>(null);
  const [error, setError] = useState(false);
  const [saving, setSaving] = useState<WriteKind | null>(null);
  const [custom, setCustom] = useState(false);
  const [daysText, setDaysText] = useState('7');
  const [pendingEnabled, setPendingEnabled] = useState<boolean | null>(null);
  const activeScope = useRef<SettingsScope | null>(null);
  const value = Number(daysText);
  const invalid = custom && (!Number.isInteger(value) || value < 1 || value > 365);
  const showSavedDays = useCallback((days: number) => {
    setDaysText(String(days));
    setCustom(![7, 14, 30].includes(days));
  }, []);

  useEffect(() => {
    setSettings(null);
    setError(false);
    setSaving(null);
    setCustom(false);
    setPendingEnabled(null);
    if (!dataOwnerId) return;
    const scope: SettingsScope = {
      stamp: { ownerId: dataOwnerId, ownerGeneration: dataOwnerGeneration },
      writing: null,
      saved: null,
      intent: null,
      hasDaysDraft: false,
      readVersion: 0,
      needsReload: false,
      async load() {
        if (activeScope.current !== scope) return;
        if (scope.writing) {
          scope.needsReload = true;
          return;
        }
        scope.needsReload = false;
        const version = ++scope.readVersion;
        const isLatest = () => activeScope.current === scope && scope.readVersion === version;
        try {
          const result = await window.electronAPI.taskManagement.read();
          if (!isLatest()) return;
          scope.saved = result;
          setSettings(result);
          setError(false);
          if (!scope.hasDaysDraft) showSavedDays(result.days);
        } catch {
          if (isLatest()) setError(true);
        }
      },
    };
    activeScope.current = scope;
    void scope.load();
    const off = window.electronAPI.taskManagement.onChanged(() => void scope.load());
    return () => {
      activeScope.current = null;
      off();
    };
  }, [dataOwnerId, dataOwnerRecoveryEpoch, dataOwnerGeneration, showSavedDays]);

  function flushSwitch(scope: SettingsScope) {
    const intent = scope.intent;
    if (!intent || scope.writing || !scope.saved) return;
    if (intent.enabled === scope.saved.enabled) {
      scope.intent = null;
      setPendingEnabled(null);
      return;
    }
    void save(intent, intent);
  }

  async function save(patch: SettingsWrite, intent?: ToggleIntent) {
    const scope = activeScope.current;
    if (!scope?.saved || scope.writing) return;
    const kind = patch === null ? 'reset' : 'days' in patch ? 'days' : 'switch';
    scope.writing = kind;
    scope.readVersion++;
    setSaving(kind);
    try {
      const result = patch === null
        ? await window.electronAPI.taskManagement.reset(scope.stamp)
        : await window.electronAPI.taskManagement.update(patch, scope.stamp);
      if (activeScope.current !== scope) return;
      scope.saved = result;
      setSettings(result);
      if (kind !== 'switch') showSavedDays(result.days);
    } catch {
      if (activeScope.current !== scope) return;
      if (kind !== 'switch') showSavedDays(scope.saved.days);
      scope.needsReload = true;
      toast.error(t('taskManagement.saveFailed'));
    } finally {
      if (activeScope.current === scope) {
        scope.writing = null;
        if (kind !== 'switch') scope.hasDaysDraft = false;
        if (intent && scope.intent === intent) {
          scope.intent = null;
          setPendingEnabled(null);
        }
        flushSwitch(scope);
        if (!scope.writing) {
          setSaving(null);
          if (scope.needsReload) void scope.load();
        }
      }
    }
  }

  const setSwitchTarget = (enabled: boolean) => {
    const scope = activeScope.current;
    if (!scope?.saved || scope.writing === 'reset') return;
    scope.intent = { enabled };
    setPendingEnabled(enabled);
    flushSwitch(scope);
  };
  const markDaysDraft = () => {
    const scope = activeScope.current;
    if (scope) scope.hasDaysDraft = true;
  };
  const checked = pendingEnabled ?? settings?.enabled ?? false;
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
            disabled={saving !== null || !settings}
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
                  disabled={!settings || saving !== null}
                  value={custom ? 'custom' : String(settings?.days ?? 7)}
                  options={daysField.options}
                  onValueChange={(choice) => {
                    if (choice === 'custom') {
                      markDaysDraft();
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
                  checked={checked}
                  disabled={!settings || saving === 'reset' || (invalid && !checked)}
                  onCheckedChange={setSwitchTarget}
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
                      disabled={saving !== null}
                      onChange={(text) => {
                        markDaysDraft();
                        setDaysText(text);
                      }}
                      onBlur={() => {
                        const scope = activeScope.current;
                        if (invalid || !scope?.saved) return;
                        if (value !== scope.saved.days) void save({ days: value });
                        else scope.hasDaysDraft = false;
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
