import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Play, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { isScopedPeer } from '@cindy/device-link';
import {
  aggregateRecapUsage, decodeRecapRows, isRecapDay, parseRecapConsent, readRecapSources,
  recapConsent, recapConsentCovers, recapConsentKey, recapThroughDay, RECAP_PRIVACY_NOTICE,
  RECAP_ROWS_CHANNEL, RECAP_START, RECAP_YEAR,
} from '@cindy/maker-shared/recap-usage';
import { RecapCat } from '@/assets/RecapCat';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { gunzipBase64ToText } from '@/lib/gzipBase64';
import { CURRENT_CINDY_REGION } from '../../../../shared/brandRegion';
import { USAGE_DEVICE_ALL, USAGE_DEVICE_LOCAL } from './UsageDeviceSelect';
import { buildYearRecaps, type YearRecap } from './yearRecap';
import { prepareYearRecap } from './recapStory';

const RecapStudio = lazy(() => import('./RecapStudio'));
const localSource = { deviceId: '', name: '', isSelf: true, online: true };
type Source = typeof localSource;
const revoked = new EventTarget();

export function YearRecapButton({ owner, device, gift }: {
  owner: string | null;
  device: string;
  gift?: { remember: () => void; hide: () => void };
}) {
  const { t } = useTranslation();
  const tr = (key: string, options?: Record<string, unknown>) => t('usageHistory.recap.consent.' + key, options);
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<Source[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const receiptKey = owner ? recapConsentKey(owner, 'desktop') : undefined;
  const [receiver, setReceiver] = useState<string>();
  const [receipt, setReceipt] = useState<ReturnType<typeof parseRecapConsent>>(null);
  const [today, setToday] = useState(recapThroughDay);
  const [step, setStep] = useState<'choose' | 'notice' | 'manage'>('choose');
  const [status, setStatus] = useState<'list' | 'reading' | 'idle' | 'failed' | 'empty'>('idle');
  const [snapshot, setSnapshot] = useState<{ data: YearRecap; source: string; partial: boolean }>();
  const [focused, setFocused] = useState(false);
  const attempt = useRef(0);
  const close = () => {
    attempt.current++;
    setSnapshot(undefined);
    setFocused(false);
    setOpen(false);
  };
  useEffect(() => {
    const unsubscribe = subscribeDataOwnerGeneration(close);
    return () => {
      unsubscribe();
      attempt.current++;
    };
  }, []);
  useEffect(() => {
    if (!open || !receiptKey || device === USAGE_DEVICE_LOCAL) return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === receiptKey && event.newValue === null) close();
    };
    revoked.addEventListener(receiptKey, close);
    window.addEventListener('storage', onStorage);
    return () => {
      revoked.removeEventListener(receiptKey, close);
      window.removeEventListener('storage', onStorage);
    };
  }, [open, receiptKey, device]);
  useEffect(() => {
    if (!open || device === USAGE_DEVICE_LOCAL || !owner) return;
    const directory = window.electronAPI.deviceLink.onDeviceDirectoryInvalidated?.(close);
    const relay = window.electronAPI.selfHostedRelay?.onChanged(close);
    const presence = window.electronAPI.deviceLink.onPresenceChanged?.((source) => {
      if (source.online && !source.remoteControlEnabled && selected.includes(source.deviceId) &&
        options.some((option) => option.deviceId === source.deviceId && !option.isSelf)) close();
    });
    return () => { directory?.(); relay?.(); presence?.(); };
  }, [open, owner, device, selected, options]);

  async function show() {
    const next = ++attempt.current;
    const scope = getDataOwnerGeneration();
    setOpen(true);
    setSnapshot(undefined);
    setToday(recapThroughDay());
    setStep('choose');
    setOptions([]);
    setSelected([]);
    setReceiver(undefined);
    setReceipt(null);
    if (device === USAGE_DEVICE_LOCAL || !owner) {
      setOptions([localSource]);
      setSelected([localSource.deviceId]);
      setStatus('idle');
      return;
    }
    setStatus('list');
    if (receiptKey) {
      try {
        const raw = localStorage.getItem(receiptKey);
        const saved = parseRecapConsent(raw);
        if (raw && !saved) localStorage.removeItem(receiptKey);
        setReceipt(saved);
      } catch {
        setReceipt(null);
      }
    }
    try {
      const [roster, route] = await Promise.all([
        window.electronAPI.deviceLink.listDevices(),
        window.electronAPI.selfHostedRelay?.command({ type: 'state' }),
      ]);
      if (next !== attempt.current || !isDataOwnerGenerationCurrent(scope)) return;
      const self = roster.devices.find((source) => source.isSelf);
      const sources = roster.devices.filter((source) => !isScopedPeer(source.deviceId) &&
        (source.isSelf || (source.controlEnabled && source.remoteControlEnabled &&
          !['ios', 'android', 'web'].includes(source.platform ?? ''))));
      const candidates: Source[] = device === USAGE_DEVICE_ALL ? sources : sources.filter((source) => source.deviceId === device);
      if (device === USAGE_DEVICE_ALL && !self) candidates.unshift(localSource);
      setOptions(candidates);
      setSelected(candidates.map((source) => source.deviceId));
      if (self && !roster.partial && !roster.stale) {
        const relay = route?.state.relay;
        const routeKey = relay ? await crypto.subtle.digest('SHA-256', new TextEncoder().encode(relay.baseUrl)) : null;
        if (next !== attempt.current || !isDataOwnerGenerationCurrent(scope)) return;
        setReceiver(JSON.stringify([self.deviceId, relay?.relayId ?? null, routeKey ? Array.from(new Uint8Array(routeKey)) : null]));
      }
      setStatus(candidates.length ? 'idle' : 'failed');
    } catch {
      if (next !== attempt.current) return;
      if (device === USAGE_DEVICE_ALL) {
        setOptions([localSource]);
        setSelected([localSource.deviceId]);
      }
      setStatus('failed');
    }
  }

  const chosen = options.filter((source) => selected.includes(source.deviceId));
  const remote = chosen.some((source) => !source.isSelf);
  const saved = remote && !!receiver && receipt?.receiver === receiver && recapConsentCovers(receipt, selected);
  const throughDay = saved && receipt ? receipt.throughDay : today;
  const reading = status === 'reading';
  const notice = RECAP_PRIVACY_NOTICE[CURRENT_CINDY_REGION === 'global' ? 'global' : 'cn'];

  async function generate() {
    if (reading || !chosen.length || !isRecapDay(throughDay) || (remote && !receiver)) return;
    const next = ++attempt.current;
    const scope = getDataOwnerGeneration();
    const current = () => next === attempt.current && isDataOwnerGenerationCurrent(scope);
    if (remote && !saved && receiptKey) {
      const grant = recapConsent(selected, throughDay, receiver);
      try {
        localStorage.setItem(receiptKey, JSON.stringify(grant));
      } catch {
        setStatus('failed');
        return;
      }
      setReceipt(grant);
    }
    setStatus('reading');
    const results = await readRecapSources(chosen, current, async (source) => {
      if (!source.online) throw new Error('Offline recap source');
      const response = source.isSelf
        ? await window.electronAPI.maker.usage.getRecapRows(throughDay)
        : await window.electronAPI.deviceLink.invoke(source.deviceId, RECAP_ROWS_CHANNEL, [throughDay]);
      if (!current()) throw new Error('Closed recap');
      return decodeRecapRows(response, throughDay, gunzipBase64ToText);
    });
    if (!current()) return;
    const history = aggregateRecapUsage(results.rows, throughDay);
    const data = buildYearRecaps(history)[0];
    if (!data) {
      setStatus(results.partial ? 'failed' : 'empty');
      return;
    }
    const source = chosen.length === 1 ? tr('thisComputer') : tr('computers', { number: chosen.length });
    setSnapshot({ data: prepareYearRecap(data, history, undefined, chosen.length === 1), partial: results.partial,
      source: remote && chosen.length === 1 ? t('usageHistory.recap.remote') : source });
    setStatus('idle');
    gift?.remember();
  }

  function withdraw() {
    if (!receiptKey) return;
    try {
      localStorage.removeItem(receiptKey);
    } catch {
      setStatus('failed');
      return;
    }
    setReceipt(null);
    revoked.dispatchEvent(new Event(receiptKey));
  }

  function dismiss() {
    const played = !!snapshot;
    close();
    if (played) gift?.hide();
  }

  if (!isRecapDay(today)) return null;
  return (
    <Dialog.Root open={open} onOpenChange={(value) => { if (value) void show(); else dismiss(); }}>
      <div className={gift ? 'mt-3 flex items-center self-center' : 'flex items-center'}>
        <Dialog.Trigger asChild>
          <Button tone="quiet" className="h-auto min-w-0 gap-2 whitespace-normal px-2 py-1 text-left">
            <RecapCat compact={!gift} />
            <span>{t(gift ? 'usageHistory.recap.invite' : 'usageHistory.recap.watch', { year: RECAP_YEAR })}</span>
            <Play size={14} aria-hidden="true" />
          </Button>
        </Dialog.Trigger>
        {gift && <Button tone="quiet" aria-label={t('titleBar.close')} onClick={() => { gift.remember(); gift.hide(); }}><X size={14} /></Button>}
      </div>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal grid place-items-center p-3">
          <Dialog.Content
            onPointerDownOutside={(event) => event.preventDefault()}
            onEscapeKeyDown={(event) => { if (focused) { event.preventDefault(); setFocused(false); } }}
            className={'modal-panel max-h-full w-full overflow-auto p-4 ' +
              (snapshot && step === 'choose' ? focused ? 'max-w-[1280px]' : 'max-w-[920px]' : 'max-w-lg')}
          >
            <div className="mb-3 flex items-center justify-between gap-2">
              <Dialog.Title className="text-16 font-medium" lang={step === 'notice' ? notice.language : undefined}>
                {step === 'notice' ? notice.title : step === 'manage' ? tr('manage') : t('usageHistory.recap.watch', { year: RECAP_YEAR })}
              </Dialog.Title>
              <Dialog.Close asChild><Button tone="quiet" aria-label={t('titleBar.close')}><X size={16} /></Button></Dialog.Close>
            </div>
            {step === 'notice' ? (
              <div className="space-y-3 text-13 text-[var(--text-secondary)]">
                <div lang={notice.language} className="space-y-3">
                  <Dialog.Description>{notice.dates}</Dialog.Description>
                  <p>{notice.usage}</p>
                  <p>{notice.transfer}</p>
                  <p>{notice.retention}</p>
                  <p>{notice.contact}</p>
                  <Button tone="quiet" onClick={() => void window.electronAPI.openExternal(notice.policyUrl)}>{notice.policy}</Button>
                </div>
                <div><Button tone="quiet" onClick={() => setStep('choose')}>{tr('back')}</Button></div>
              </div>
            ) : step === 'manage' ? (
              <div className="space-y-3">
                <Dialog.Description>{tr('manageDescription')}</Dialog.Description>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button tone="quiet" onClick={() => setStep('choose')}>{tr('back')}</Button>
                  <Button disabled={!receipt} onClick={withdraw}>{tr('withdraw')}</Button>
                </div>
                {status === 'failed' && <p role="status">{tr('unavailable')}</p>}
              </div>
            ) : snapshot ? (
              <>
                <Dialog.Description className="text-13 text-[var(--text-secondary)]">
                  {snapshot.source}{snapshot.partial ? ' · ' + t('usageHistory.recap.partial') : ''}
                </Dialog.Description>
                {receipt && <Button tone="quiet" onClick={() => setStep('manage')}>{tr('manage')}</Button>}
                <Suspense fallback={<div aria-busy="true">{tr('loading')}</div>}>
                  <RecapStudio data={snapshot.data} source={snapshot.source + (snapshot.partial ? ' · ' + t('usageHistory.recap.partial') : '')} exporting={() => undefined} focused={focused} setFocused={setFocused} />
                </Suspense>
              </>
            ) : (
              <div className="space-y-3">
                <Dialog.Description className="text-13 text-[var(--text-secondary)]">
                  {remote ? tr('remote') : tr('local')}<br />{RECAP_START} – {throughDay}
                </Dialog.Description>
                {options.length > 0 && <fieldset className="space-y-2" disabled={reading}>
                  <legend className="mb-1 text-13">{tr('source')}</legend>
                  {options.map((source) => <label className="flex items-center gap-2 break-all text-13" key={source.deviceId}>
                    {options.length > 1 && <Checkbox checked={selected.includes(source.deviceId)} onChange={(event) => {
                      const checked = event.currentTarget.checked;
                      setSelected((previous) => checked ? [...previous, source.deviceId] : previous.filter((id) => id !== source.deviceId));
                      setStatus('idle');
                    }} />}
                    <span>{source.name || tr('thisComputer')}{!source.online ? ' · ' + tr('offline') : ''}</span>
                  </label>)}
                </fieldset>}
                {remote && <p className="text-12 text-[var(--text-secondary)]">{tr('computers', { number: chosen.length })}</p>}
                {status !== 'idle' && <p role="status" className="text-13 text-[var(--text-secondary)]">
                  {tr(status === 'empty' ? 'empty' : status === 'failed' || (remote && status !== 'list' && !receiver) ? 'unavailable' : 'loading')}
                </p>}
                {remote && !receiver && status === 'idle' && <p role="status">{tr('unavailable')}</p>}
                <div className="flex flex-wrap gap-2">
                  <Button tone="quiet" disabled={reading} onClick={() => setStep('notice')}>{tr('notice')}</Button>
                  {receipt && <Button tone="quiet" onClick={() => setStep('manage')}>{tr('manage')}</Button>}
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button tone="quiet" onClick={dismiss}>{tr('later')}</Button>
                  <Button disabled={!chosen.length || reading || (remote && !receiver)} onClick={() => void generate()}>{tr(remote && !saved ? 'agree' : 'generate')}</Button>
                </div>
              </div>
            )}
          </Dialog.Content>
        </Dialog.Overlay>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
