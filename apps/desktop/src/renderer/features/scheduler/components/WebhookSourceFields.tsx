import { useId, useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Collapse } from '@/components/ui/collapse';
import { FormField } from '@/components/ui/form-field';
import { Input, Textarea } from '@/components/ui/input';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { cn } from '@/lib/utils';
import { SCHEDULE_WEBHOOK_PRESETS } from '@cindy/maker-scheduler/webhook-formats';
import { parseWebhookCooldownSeconds, parseWebhookFormatText, supportsWebhookCooldown, validGithubRepositories } from '../lib/scheduleFormLogic';
import { GithubAppCard } from '@/features/cc-agent/GithubAppCard';
import { WebhookEventSelect } from './WebhookEventSelect';
import { PluginEventSourceFields } from './PluginEventSourceFields';
import type { SchedulePluginEventSource } from '@cindy/maker-scheduler/plugin-events';
import type { GhostEventSourceCandidate } from '../../../../shared/ghost';

const hintClass = 'text-12 leading-relaxed text-[var(--text-secondary)]';

type Family = 'github' | 'gitlab';
const FAMILY_PRESETS: Record<Family, { item: string; connections: readonly string[]; mrConnections?: readonly string[] }> = {
  github: { item: 'github-item', connections: ['github-app', 'github'] },
  gitlab: { item: 'gitlab-item', connections: ['gitlab-plugin', 'gitlab', 'gitlab-token'], mrConnections: ['gitlab-plugin', 'gitlab-mr-poll'] },
};
const familyOf = (preset: string): Family | null =>
  (Object.keys(FAMILY_PRESETS) as Family[]).find((family) =>
    FAMILY_PRESETS[family].item === preset ||
    FAMILY_PRESETS[family].connections.includes(preset) ||
    (FAMILY_PRESETS[family].mrConnections?.includes(preset) ?? false)) ?? null;
const CONNECTION_LABELS: Record<string, string> = {
  'github-app': 'cindy',
  github: 'manual',
  gitlab: 'gitlabSigned',
  'gitlab-token': 'gitlabToken',
  'gitlab-plugin': 'gitlabPlugin',
  'gitlab-mr-poll': 'gitlabMrPoll',
};

interface WebhookSourceFieldsProps {
  preset: string;
  signed: boolean;
  cooldownSeconds?: string;
  onCooldownSecondsChange?(value: string): void;
  formatText: string;
  events: string;
  repositories?: string;
  onRepositoriesChange?(value: string): void;
  onEventsChange(value: string): void;
  footerAction?: ReactNode;
  onPresetChange(value: string): void;
  onConnectionChange?(value: string): void;
  onSignedChange(value: boolean): void;
  onFormatChange(value: string): void;
  pluginSources?: readonly SchedulePluginEventSource[];
  pluginCandidates?: readonly GhostEventSourceCandidate[] | null;
  onPluginSourcesChange?(value: SchedulePluginEventSource[]): void;
  addressSourcesAvailable?: boolean;
  itemScope?: boolean;
  itemFields?: ReactNode;
  itemNeedsConnection?: boolean;
  gitlabMrItem?: boolean;
  gitlabPluginAvailable?: boolean;
  gitlabPluginFields?: ReactNode;
}

export function WebhookSourceFields({
  preset,
  signed,
  cooldownSeconds,
  onCooldownSecondsChange,
  formatText,
  events,
  repositories = '',
  onRepositoriesChange,
  onEventsChange,
  footerAction,
  onPresetChange,
  onConnectionChange = onPresetChange,
  onSignedChange,
  onFormatChange,
  pluginSources = [],
  pluginCandidates = null,
  onPluginSourcesChange,
  addressSourcesAvailable = true,
  itemScope = false,
  itemFields,
  itemNeedsConnection = false,
  gitlabMrItem = false,
  gitlabPluginAvailable = false,
  gitlabPluginFields,
}: WebhookSourceFieldsProps) {
  const { t } = useTranslation();
  const [advancedOpen, setAdvancedOpen] = useState(!signed || Boolean(cooldownSeconds));
  const connectionId = useId();
  const scopeId = useId();
  const family = familyOf(preset);
  const pluginSource = preset === 'plugin';
  const gitlabPlugin = preset === 'gitlab-plugin';
  const gitlabMrPoll = preset === 'gitlab-mr-poll';
  const connectionsOf = (value: Family, mr = false) => {
    const base = mr && FAMILY_PRESETS[value].mrConnections ? FAMILY_PRESETS[value].mrConnections : FAMILY_PRESETS[value].connections;
    return base.filter((connection) => connection === preset
      || (connection === 'gitlab-plugin' ? gitlabPluginAvailable : connection === 'gitlab-mr-poll' ? true : addressSourcesAvailable));
  };
  const repositoryScope = !!family && !itemScope;
  const offeredConnections = family ? connectionsOf(family, itemScope && gitlabMrItem) : [];
  const connectionVisible = !!family && (repositoryScope || (itemNeedsConnection && (!gitlabMrItem || offeredConnections.length > 1)));
  const addressPreset = family && offeredConnections.includes(preset) ? preset : null;
  const addressSettings = !pluginSource && !gitlabPlugin && !gitlabMrPoll;
  const appSource = repositoryScope && preset === 'github-app';
  const [lastConnection, setLastConnection] = useState<Record<Family, string>>({
    github: preset === 'github' ? 'github' : 'github-app',
    gitlab: preset === 'gitlab-token' || preset === 'gitlab' ? preset : gitlabPluginAvailable ? 'gitlab-plugin' : 'gitlab',
  });
  const known = !!family || pluginSource || preset === 'custom' || SCHEDULE_WEBHOOK_PRESETS.some((item) => item.id === preset);
  const pluginOption = pluginSource || (pluginCandidates?.length ?? 0) > 0
    ? [{ value: 'plugin', label: t('scheduler.editor.webhook.plugin.source') }] : [];
  const familyOption = (value: Family) => ({ value, label: value === 'github' ? 'GitHub' : 'GitLab' });
  const options = addressSourcesAvailable ? [
    ...SCHEDULE_WEBHOOK_PRESETS.filter((item) => item.id !== 'gitlab-token')
      .map((item) => (item.id === 'github' || item.id === 'gitlab' ? familyOption(item.id) : { value: item.id, label: item.label })),
    { value: 'custom', label: t('scheduler.editor.webhook.sourceCustom') },
    ...pluginOption,
    ...(known ? [] : [{ value: preset, label: preset }]),
  ] : [...pluginOption, familyOption('github'), familyOption('gitlab')];
  const chooseConnection = (value: string) => {
    if (family && value !== 'gitlab-mr-poll') setLastConnection((current) => ({ ...current, [family]: value }));
    onConnectionChange(value);
  };
  const repositoryConnection = (value: Family): string | null => {
    const offered = connectionsOf(value);
    return offered.includes(lastConnection[value]) ? lastConnection[value] : offered[0] ?? null;
  };
  const chooseFamily = (value: Family) => {
    if (family === value) return;
    onPresetChange(repositoryConnection(value) ?? FAMILY_PRESETS[value].item);
  };
  const formatInvalid =
    preset === 'custom' && formatText.trim() !== '' && !parseWebhookFormatText(formatText);

  return (
    <div className="flex min-w-0 flex-col gap-4 border-t border-[var(--border-default)] pt-4">
      <div>
        <FormField label={t('scheduler.editor.webhook.sourceLabel')}>
          {(control) => (
            <Select
              {...control}
              label={t('scheduler.editor.webhook.sourceLabel')}
              className="w-full"
              value={family ?? preset}
              options={options}
              onValueChange={(value) => (value === 'github' || value === 'gitlab' ? chooseFamily(value) : onPresetChange(value))}
            />
          )}
        </FormField>
      </div>
      {family && (
        <fieldset className="flex min-w-0 flex-col gap-3">
          <legend className="mb-2 text-13 font-medium text-[var(--text-primary)]">{t('scheduler.editor.webhook.scopeLabel')}</legend>
          {(['repository', 'item'] as const).map((scope) => {
            const checked = scope === 'item' ? itemScope : repositoryScope;
            const disabled = scope === 'repository' && !repositoryConnection(family) && !repositoryScope;
            const key = family === 'gitlab' ? (scope === 'item' ? 'gitlabItem' : 'project') : scope;
            const label = t(`scheduler.editor.webhook.scope.${key}`);
            const hint = disabled ? t('scheduler.editor.webhook.scope.repositoryNeedsAccount') : t(`scheduler.editor.webhook.scope.${key}Hint`);
            return <label key={scope} className={cn('flex min-w-0 items-start gap-2 py-1 text-13 text-[var(--text-primary)]',
              disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer')}>
              <input type="radio" name={scopeId} checked={checked} disabled={disabled} aria-label={label}
                aria-describedby={`${scopeId}-${scope}`} className="mt-1 shrink-0 accent-[var(--text-primary)]"
                onChange={() => onPresetChange(scope === 'item' ? FAMILY_PRESETS[family].item : repositoryConnection(family) ?? lastConnection[family])} />
              <span className="min-w-0">
                <span>{label}</span>
                <span id={`${scopeId}-${scope}`} className={`mt-1 block ${hintClass}`}>{hint}</span>
              </span>
            </label>;
          })}
        </fieldset>
      )}
      {itemScope && itemFields}
      {connectionVisible && (
        <fieldset className="flex min-w-0 flex-col gap-3">
          <legend className="mb-2 text-13 font-medium text-[var(--text-primary)]">{t('scheduler.editor.webhook.connectionLabel')}</legend>
          {offeredConnections.map((value) => {
            const mode = CONNECTION_LABELS[value];
            return <label key={value} className="flex min-w-0 cursor-pointer items-start gap-2 py-1 text-13 text-[var(--text-primary)]">
              <input type="radio" name={connectionId} checked={addressPreset === value}
                aria-label={t(`scheduler.editor.webhook.${mode}Connection`)} aria-describedby={`${connectionId}-${mode}`} className="mt-1 shrink-0 accent-[var(--text-primary)]"
                onChange={() => chooseConnection(value)} />
              <span className="min-w-0">
                <span>{t(`scheduler.editor.webhook.${mode}Connection`)}</span>
                <span id={`${connectionId}-${mode}`} className={`mt-1 block ${hintClass}`}>{t(`scheduler.editor.webhook.${mode}ConnectionHint`)}</span>
              </span>
            </label>;
          })}
        </fieldset>
      )}
      {repositoryScope && gitlabPlugin && gitlabPluginFields}
      {gitlabPlugin && footerAction}
      {pluginSource && (
        <PluginEventSourceFields value={pluginSources} candidates={pluginCandidates}
          onChange={(value) => onPluginSourcesChange?.(value)} />
      )}
      {pluginSource && footerAction}
      {appSource && <GithubAppCard automation repositories={repositories.split(/[\s,]+/).filter(Boolean)} />}
      {appSource && (
        <>
          <FormField
            label={t('scheduler.editor.webhook.repositoriesLabel')}
            hint={t('scheduler.editor.webhook.repositoriesHint')}
            error={repositories.trim() && !validGithubRepositories(repositories)
              ? t('scheduler.editor.webhook.repositoriesInvalid') : undefined}
          >
            {(control) => <Textarea {...control} value={repositories} onChange={value => onRepositoriesChange?.(value)}
              rows={3} spellCheck={false} placeholder="makecindy/cindy" />}
          </FormField>
          {footerAction}
        </>
      )}
      {addressSettings && !itemScope && <WebhookEventSelect key={preset} preset={preset} value={events} onChange={onEventsChange} />}
      {repositoryScope && preset === 'github' && <p className={hintClass}>{t('scheduler.editor.webhook.manualSetupHint')}</p>}
      {connectionVisible && family === 'gitlab' && !gitlabPlugin && !gitlabMrPoll && <p className={hintClass}>{t('scheduler.editor.webhook.gitlabSetupHint')}</p>}
      {preset === 'custom' ? (
        <FormField
          label={t('scheduler.editor.webhook.customLabel')}
          hint={t('scheduler.editor.webhook.customHint')}
          error={formatInvalid ? t('scheduler.editor.webhook.customInvalid') : undefined}
        >
          {(control) => (
            <Textarea
              {...control}
              value={formatText}
              onChange={onFormatChange}
              rows={6}
              spellCheck={false}
              className="resize-y font-mono text-12 leading-relaxed"
            />
          )}
        </FormField>
      ) : null}
      {!appSource && addressSettings && (!itemScope || itemNeedsConnection) && preset !== 'custom' && !signed && (
        <p className="text-12 leading-relaxed text-[var(--text-primary)]">
          {t('scheduler.editor.webhook.unsignedWarning')}
        </p>
      )}
      {!appSource && addressSettings && (!itemScope || itemNeedsConnection) && <div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            variant="secondary"
            tone="quiet"
            compact
            size="sm"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen(!advancedOpen)}
          >
            {t('routines.advancedSettings')}
            <ChevronDown
              size={14}
              aria-hidden
              className={cn('transition-transform', advancedOpen && 'rotate-180')}
            />
          </Button>
          {footerAction}
        </div>
        <Collapse open={advancedOpen}>
          <div className="flex flex-col gap-4 pt-4">
            {preset !== 'custom' && (
              <div className="flex items-center justify-between gap-4">
                <div className="flex min-w-0 flex-col gap-1">
                  <span className="text-13 font-medium text-[var(--text-primary)]">
                    {t('scheduler.editor.webhook.signedLabel')}
                  </span>
                  <span className={hintClass}>{t('scheduler.editor.webhook.signedHint')}</span>
                </div>
                <Switch
                  aria-label={t('scheduler.editor.webhook.signedLabel')}
                  checked={signed}
                  onCheckedChange={onSignedChange}
                />
              </div>
            )}
            {onCooldownSecondsChange && supportsWebhookCooldown(preset) && (
              <FormField
                label={t('scheduler.editor.webhook.cooldownLabel')}
                hint={t('scheduler.editor.webhook.cooldownHint')}
                error={parseWebhookCooldownSeconds(cooldownSeconds ?? '') === undefined
                  ? t('scheduler.editor.webhook.cooldownInvalid') : undefined}
              >
                {(control) => <Input {...control} inputMode="decimal" placeholder="300"
                  value={cooldownSeconds ?? ''} onChange={onCooldownSecondsChange} />}
              </FormField>
            )}
            <p className={hintClass}>{t('scheduler.editor.webhook.quotaHint')}</p>
          </div>
        </Collapse>
      </div>}
    </div>
  );
}
