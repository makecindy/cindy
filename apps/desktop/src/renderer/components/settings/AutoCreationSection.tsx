import { generalSettings } from './GeneralSettings.settings-search';
import { useSettingDefinition } from './useSettingDefinition';
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { SETTINGS_HINT, SettingsCard, SettingsField, SettingsRow, SettingsSection } from '@/components/ui/settings-rows';
import type { QuotaDetails, QuotaRequest } from '../../../shared/autoCreation';
import { DefaultOverrideControls } from './DefaultOverrideControls';
import { SettingsTextInput } from './SettingsTextInput';

function Usage({ rows }: { rows: QuotaDetails['host'] }) {
  const { t, i18n } = useTranslation();
  const periods = [t('settings.autoCreation.ten'), t('settings.autoCreation.hour'), t('settings.autoCreation.day')];
  const format = new Intl.DateTimeFormat(i18n.language, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return <>
    <table className="w-full text-left text-12 tabular-nums">
      <thead className="text-[var(--text-secondary)]"><tr>
        <th className="font-normal">{t('settings.autoCreation.period')}</th>
        <th className="text-right font-normal">{t('settings.autoCreation.available')}</th>
        <th className="text-right font-normal">{t('settings.autoCreation.next')}</th>
      </tr></thead>
      <tbody>{rows.map((row, i) => <tr key={row.windowMs}>
        <th scope="row" className="pt-2 font-normal">{periods[i]}</th>
        <td className="pt-2 text-right">{row.limit === null ? t('settings.autoCreation.disabled') : [row.remaining, row.limit].join(' / ')}</td>
        <td className="pt-2 text-right">{row.limit === null ? '—' : row.nextAt !== null ? format.format(row.nextAt)
          : row.inFlight ? t('settings.autoCreation.pending') : t('settings.autoCreation.none')}</td>
      </tr>)}</tbody>
    </table>
    {rows.some(row => row.inFlight > 0) && <p className={SETTINGS_HINT}>{t('settings.autoCreation.estimate')}</p>}
  </>;
}

function DailyLimitRow({ host, value, defaultLimit, busy, save }: {
  host?: boolean;
  value: number | null;
  defaultLimit: number;
  busy: boolean;
  save: (change: QuotaRequest) => void;
}) {
  const { t } = useTranslation();
  const setting = useSettingDefinition(host ? generalSettings.autoCreationHost : generalSettings.autoCreation);
  const label = host ? setting.title : t('settings.autoCreation.label');
  const [draft, setDraft] = useState<string | null>(null);
  const number = Number(draft);
  const valid = Number.isSafeInteger(number) && number > 0;
  const apply = (limit: number) => {
    setDraft(null);
    save(host ? { hostDaily: limit } : { daily: limit });
  };

  return (
    <SettingsRow
      title={<span id={host ? generalSettings.autoCreationHost.targetId : undefined}>{label}</span>}
      hint={draft !== null && !valid ? <span role="alert" className="text-[var(--text-danger)]">{t('settings.autoCreation.invalid')}</span> : setting.description}
      wrap
      trailing={
        <div className="flex flex-wrap items-center gap-2">
          {!host && value !== null && <Button data-settings-search-action="Confirm disabling the session daily limit"
            size="sm" tone="quiet" disabled={busy} onClick={() => { setDraft(null); save({ daily: null }); }}>
            {t('settings.autoCreation.off')}
          </Button>}
          <DefaultOverrideControls isCustomized={value !== defaultLimit} disabled={busy} showCustomizedBadge={false}
            onReset={() => apply(defaultLimit)} />
          <SettingsTextInput
            {...setting.controlProps}
            type="number"
            min={1}
            aria-label={label}
            aria-invalid={draft !== null && !valid}
            placeholder={value === null ? t('settings.autoCreation.disabled') : undefined}
            value={draft ?? (value === null ? '' : String(value))}
            onChange={setDraft}
            disabled={busy}
            onKeyDown={event => {
              if (event.key === 'Enter' && valid && number !== value) apply(number);
              if (event.key === 'Escape' && draft !== null) {
                event.stopPropagation();
                setDraft(null);
              }
            }}
            size="md"
            className="w-24 shrink-0"
          />
          <Button data-settings-search-action="Confirm a custom automatic creation limit" size="sm"
            disabled={busy || !valid || number === value} onClick={() => apply(number)}>{t('settings.autoCreation.apply')}</Button>
        </div>
      }
    />
  );
}

export function AutoCreationSection() {
  const { t } = useTranslation();
  const [details, setDetails] = useState<QuotaDetails>();
  const [expanded, setExpanded] = useState(false);
  const [session, setSession] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<'read' | 'save' | null>(null);
  const generation = useRef(0);
  const Chevron = expanded ? ChevronDown : ChevronRight;

  async function load(input: QuotaRequest, silent = false) {
    const id = ++generation.current;
    const updateError = (value: typeof error) => setError(previous => silent && previous === 'save' ? previous : value);
    if (!silent) setBusy(true);
    try {
      const next = await window.electronAPI.dialog.autoCreation(input);
      if (id !== generation.current) return;
      setDetails(next);
      setSession(next.caller ? input.sessionId ?? '' : '');
      updateError(null);
    } catch {
      if (id !== generation.current) return;
      updateError(input.daily !== undefined || input.hostDaily !== undefined ? 'save' : 'read');
    } finally {
      if (!silent) setBusy(false);
    }
  }

  useEffect(() => { void load({}); }, []);
  useEffect(() => {
    if (!expanded || busy || !details) return;
    let pending = false;
    const refreshVisible = async () => {
      if (document.hidden || pending) return;
      pending = true;
      await load({ sessionId: session || undefined }, true);
      pending = false;
    };
    const now = Date.now();
    const nextAt = Math.min(...[...details.host, ...(details.caller ?? [])].map(row => row.nextAt ?? Infinity));
    const expiry = nextAt > now && nextAt < now + 3_000 ? window.setTimeout(refreshVisible, nextAt - now) : undefined;
    const timer = window.setInterval(refreshVisible, 3_000);
    window.addEventListener('focus', refreshVisible);
    document.addEventListener('visibilitychange', refreshVisible);
    return () => {
      window.clearTimeout(expiry);
      window.clearInterval(timer);
      window.removeEventListener('focus', refreshVisible);
      document.removeEventListener('visibilitychange', refreshVisible);
    };
  }, [expanded, busy, details, session]);
  const save = (change: QuotaRequest) => void load({ ...change, sessionId: session || undefined });
  const refresh = () => save({});
  return <SettingsSection title={t('settings.autoCreation.title')}>
    <SettingsCard>
      {error && <SettingsRow title={t('settings.autoCreation.error')} value={t('settings.autoCreation.refresh')} disabled={busy} onClick={refresh} />}
      {details && <>
        <DailyLimitRow value={details.daily} defaultLimit={details.defaults.daily} busy={busy} save={save} />
        <DailyLimitRow host value={details.hostDaily} defaultLimit={details.defaults.hostDaily} busy={busy} save={save} />
        <SettingsRow title={t('settings.autoCreation.usage')} aria-expanded={expanded} disabled={busy}
          onClick={() => { if (!expanded) refresh(); setExpanded(!expanded); }} trailing={<Chevron size={14} />} />
      </>}
      {expanded && details && <>
        <SettingsField title={t('settings.autoCreation.caller')}>
          {details.sessions.length ? <Select data-settings-search-action="Inspect usage for a selected calling session" width="full" label={t('settings.autoCreation.choose')} value={session} disabled={busy}
            options={details.sessions.map(row => ({ value: row.id, label: row.title || t('settings.autoCreation.task') }))}
            onValueChange={sessionId => void load({ sessionId })} /> : <p className={SETTINGS_HINT}>{t('settings.autoCreation.empty')}</p>}
          {details.caller && <Usage rows={details.caller} />}
        </SettingsField>
        <SettingsField title={t('settings.autoCreation.host')}><Usage rows={details.host} /></SettingsField>
      </>}
    </SettingsCard>
  </SettingsSection>;
}
