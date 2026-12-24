import { useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SharedTaskOfflineRetention as Retention } from '@cindy/device-link';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';

export function SharedTaskOfflineRetention({ value, busy, onSave }: {
  value: Retention;
  busy: boolean;
  onSave(retention: Retention): void;
}) {
  const { t } = useTranslation();
  const inputId = useId();
  const hintId = useId();
  const [minutes, setMinutes] = useState(String(value.minutes));
  const [permanent, setPermanent] = useState(value.permanent);
  const valid = /^\d+$/.test(minutes) && Number(minutes) <= 1440;
  const duration = valid ? Number(minutes) : value.minutes;
  const changed = duration !== value.minutes || permanent !== value.permanent;

  return <div className="space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label className="text-13 font-medium" htmlFor={inputId}>{t('sharedTask.retentionMinutes')}</label>
      <Input id={inputId} type="number" size="sm" surface="ivory" className="w-24" min={0} max={1440} step={1}
        value={minutes} onChange={setMinutes} disabled={busy || permanent} error={!valid && !permanent}
        aria-invalid={!valid && !permanent} aria-describedby={hintId} />
    </div>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <label className="inline-flex items-center gap-2 text-13">
        <Checkbox checked={permanent} disabled={busy} aria-describedby={hintId}
          onChange={event => {
            if (!valid) setMinutes(String(value.minutes));
            setPermanent(event.currentTarget.checked);
          }} />
        {t('sharedTask.retentionPermanent')}
      </label>
      <Button type="button" variant="secondary" size="sm" disabled={!changed || !valid || busy}
        onClick={() => onSave({ minutes: duration, permanent })}>{t('common.save')}</Button>
    </div>
    <p id={hintId} className="text-12 leading-relaxed text-[var(--text-secondary)]">
      {t(permanent ? 'sharedTask.retentionPermanentHint' : 'sharedTask.retentionHint')}
    </p>
  </div>;
}
