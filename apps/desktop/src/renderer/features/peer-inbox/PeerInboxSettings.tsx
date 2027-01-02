import { useState } from 'react';
import { Monitor } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  PEER_INBOX_ARRIVALS,
  PEER_INBOX_CAP_MAX,
  PEER_INBOX_CAP_MIN,
  PEER_INBOX_RECEIVE_MODES,
  PEER_INBOX_SCHEDULE_MINUTES,
  type PeerInboxArrival,
  type PeerInboxPreferencePatch,
  type PeerInboxReceiveMode,
  type PeerInboxResultCode,
  type PeerInboxSnapshot,
} from '@/../shared/peerInbox';
import { Button } from '@/components/ui/button';
import { Select } from '@/components/ui/select';
import { Switch } from '@/components/ui/switch';
import { toast } from '@/components/ui/toast';
import { cn } from '@/lib/utils';

import { runPeerInboxAction } from './usePeerInbox';

type Translate = (key: string, options?: Record<string, unknown>) => string;

export function reportPeerInboxError(t: Translate, code: PeerInboxResultCode): void {
  toast.error(t(`peerInbox.error.${code}`));
}

export async function patchPeerInboxPreferences(t: Translate, patch: PeerInboxPreferencePatch): Promise<boolean> {
  const result = await runPeerInboxAction({ kind: 'preferences', patch });
  if (!result.ok) reportPeerInboxError(t, result.code);
  return result.ok;
}

export function peerInboxDeviceLabel(t: Translate, snapshot: PeerInboxSnapshot): string {
  if (snapshot.handlesHere) return snapshot.preferences.deviceName ?? t('peerInbox.settings.thisDevice');
  return snapshot.preferences.deviceName ?? t('peerInbox.settings.otherDevice');
}

const ROW = 'flex min-h-9 items-center justify-between gap-3';
const ROW_LABEL = 'min-w-0 text-13 text-[var(--text-primary)]';
const VALUE = 'text-13 text-[var(--text-secondary)]';

export function PeerInboxArrivalSelect({ value, onChange, personDefault, disabled }: {
  value: PeerInboxArrival | 'default';
  onChange(value: PeerInboxArrival | 'default'): void;
  personDefault?: PeerInboxArrival;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const options = [
    ...(personDefault
      ? [{ value: 'default', label: t('peerInbox.arrival.default', { value: t(`peerInbox.arrival.${personDefault}`) }) }]
      : []),
    ...PEER_INBOX_ARRIVALS.map(arrival => ({ value: arrival, label: t(`peerInbox.arrival.${arrival}`) })),
  ];
  return (
    <Select
      size="inline"
      label={t('peerInbox.arrival.label')}
      value={value}
      options={options}
      disabled={disabled}
      className={VALUE}
      onValueChange={next => onChange(next as PeerInboxArrival | 'default')}
    />
  );
}

function ModeChoice({ mode, selected, onSelect }: { mode: PeerInboxReceiveMode; selected: boolean; onSelect(): void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className="flex w-full items-start gap-2.5 rounded-lg px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus-ring)]"
    >
      <span
        aria-hidden="true"
        className={cn(
          'mt-[3px] flex size-[14px] shrink-0 items-center justify-center rounded-full border',
          selected ? 'border-[var(--text-primary)]' : 'border-[var(--text-tertiary)]',
        )}
      >
        {selected && <span className="size-[6px] rounded-full bg-[var(--text-primary)]" />}
      </span>
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="text-13 font-medium leading-[1.43] text-[var(--text-primary)]">{t(`peerInbox.mode.${mode}`)}</span>
        <span className="text-12 leading-[1.43] text-[var(--text-secondary)]">{t(`peerInbox.mode.${mode}Hint`)}</span>
      </span>
    </button>
  );
}

export function PeerInboxPreferenceRows({ snapshot, showCap = true }: { snapshot: PeerInboxSnapshot; showCap?: boolean }) {
  const { t } = useTranslation();
  const { preferences } = snapshot;
  const patch = (next: PeerInboxPreferencePatch) => void patchPeerInboxPreferences(t, next);
  return (
    <>
      <div className={ROW}>
        <span className={ROW_LABEL}>{t('peerInbox.arrival.label')}</span>
        <PeerInboxArrivalSelect
          value={preferences.arrival}
          onChange={arrival => arrival !== 'default' && patch({ arrival })}
        />
      </div>
      {preferences.arrival === 'scheduled' && (
        <div className={ROW}>
          <span className={ROW_LABEL}>{t('peerInbox.settings.every')}</span>
          <Select
            size="inline"
            label={t('peerInbox.settings.every')}
            value={String(preferences.scheduleMinutes)}
            options={PEER_INBOX_SCHEDULE_MINUTES.map(minutes => ({
              value: String(minutes), label: t('peerInbox.settings.minutes', { n: minutes }),
            }))}
            className={VALUE}
            onValueChange={value => patch({ scheduleMinutes: Number(value) })}
          />
        </div>
      )}
      {showCap && (
        <div className={ROW}>
          <span className={ROW_LABEL}>{t('peerInbox.settings.cap')}</span>
          <Select
            size="inline"
            label={t('peerInbox.settings.cap')}
            value={String(preferences.hourlyCap)}
            options={Array.from({ length: PEER_INBOX_CAP_MAX - PEER_INBOX_CAP_MIN + 1 }, (_, index) => {
              const count = PEER_INBOX_CAP_MIN + index;
              return { value: String(count), label: t('peerInbox.settings.capValue', { n: count }) };
            })}
            className={VALUE}
            contentClassName="max-h-64"
            onValueChange={value => patch({ hourlyCap: Number(value) })}
          />
        </div>
      )}
    </>
  );
}

function ModeGroup({ snapshot }: { snapshot: PeerInboxSnapshot }) {
  const { t } = useTranslation();
  return (
    <div role="radiogroup" aria-label={t('peerInbox.settings.modeLabel')} className="-mx-2 flex flex-col">
      {PEER_INBOX_RECEIVE_MODES.map(mode => (
        <ModeChoice
          key={mode}
          mode={mode}
          selected={snapshot.preferences.receiveMode === mode}
          onSelect={() => void patchPeerInboxPreferences(t, { receiveMode: mode })}
        />
      ))}
    </div>
  );
}

export function PeerInboxSettingsPanel({ snapshot }: { snapshot: PeerInboxSnapshot }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const enabled = Boolean(snapshot.settings?.enabled);
  const run = async (kind: 'enableHere' | 'disable') => {
    setBusy(true);
    const result = await runPeerInboxAction({ kind });
    setBusy(false);
    if (!result.ok) reportPeerInboxError(t, result.code);
  };
  return (
    <div className="flex flex-col">
      <label className={cn(ROW, 'px-4 py-2')}>
        <span className="text-13 font-medium text-[var(--text-primary)]">{t('peerInbox.settings.receive')}</span>
        <Switch
          checked={enabled}
          disabled={busy}
          aria-label={t('peerInbox.settings.receive')}
          onCheckedChange={checked => void run(checked ? 'enableHere' : 'disable')}
        />
      </label>
      {enabled && (
        <>
          <div className="border-t border-[var(--border-default)] px-4 py-3">
            <div className="pb-1.5 text-12 text-[var(--text-secondary)]">{t('peerInbox.settings.modeLabel')}</div>
            <ModeGroup snapshot={snapshot} />
          </div>
          <div className="border-t border-[var(--border-default)] px-4 py-2">
            <div className={ROW}>
              <span className={ROW_LABEL}>{t('peerInbox.settings.device')}</span>
              <span className={cn(VALUE, 'flex min-w-0 items-center gap-1.5')}>
                <Monitor size={14} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{peerInboxDeviceLabel(t, snapshot)}</span>
              </span>
            </div>
            {!snapshot.handlesHere && (
              <div className="flex justify-end pb-1">
                <Button variant="secondary" size="sm" loading={busy} onClick={() => void run('enableHere')}>
                  {t('peerInbox.settings.useThis')}
                </Button>
              </div>
            )}
          </div>
          <div className="border-t border-[var(--border-default)] px-4 py-2">
            <PeerInboxPreferenceRows snapshot={snapshot} />
          </div>
          <p className="border-t border-[var(--border-default)] px-4 py-3 text-12 leading-[1.5] text-[var(--text-secondary)] [text-wrap:pretty]">
            {t('peerInbox.settings.hint')}
          </p>
        </>
      )}
    </div>
  );
}

export function PeerInboxWelcome({ snapshot }: { snapshot: PeerInboxSnapshot }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const enable = async () => {
    setBusy(true);
    const result = await runPeerInboxAction({ kind: 'enableHere' });
    setBusy(false);
    if (!result.ok) reportPeerInboxError(t, result.code);
  };
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-6 py-10">
      <div className="flex w-full max-w-[440px] flex-col">
        <h1 className="text-20 font-semibold leading-[1.2] text-[var(--text-primary)]">{t('peerInbox.welcome.title')}</h1>
        <p className="mt-2 text-13 leading-[1.54] text-[var(--text-secondary)] [text-wrap:pretty]">{t('peerInbox.welcome.body')}</p>
        <div className="mt-5 rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] px-4 py-2">
          <div className="pb-1 pt-1.5 text-12 text-[var(--text-secondary)]">{t('peerInbox.settings.modeLabel')}</div>
          <ModeGroup snapshot={snapshot} />
          <div className="mt-1 border-t border-[var(--border-default)] pt-1">
            <div className={ROW}>
              <span className={ROW_LABEL}>{t('peerInbox.settings.device')}</span>
              <span className={cn(VALUE, 'flex min-w-0 items-center gap-1.5')}>
                <Monitor size={14} aria-hidden="true" className="shrink-0" />
                <span className="truncate">{t('peerInbox.settings.thisDevice')}</span>
              </span>
            </div>
            <PeerInboxPreferenceRows snapshot={snapshot} showCap={false} />
          </div>
        </div>
        <div className="mt-5">
          <Button variant="cta" size="lg" loading={busy} className="px-5" onClick={() => void enable()}>
            {t('peerInbox.welcome.enable')}
          </Button>
        </div>
        <p className="mt-4 text-12 leading-[1.5] text-[var(--text-secondary)]">{t('peerInbox.welcome.hint')}</p>
      </div>
    </div>
  );
}
