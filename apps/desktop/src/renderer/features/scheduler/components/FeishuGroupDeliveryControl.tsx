import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';

type Api = NonNullable<Window['electronAPI']['maker']['schedule']['feishuGroupDelivery']>;
type View = NonNullable<Awaited<ReturnType<Api>>>;

export function FeishuGroupDeliveryControl({ scheduleId, updatedAt }: { scheduleId: string; updatedAt: number }) {
  const { t } = useTranslation();
  const api = window.electronAPI?.maker?.schedule?.feishuGroupDelivery;
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View | null>(null);
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!api || !open) return;
    let current = true;
    setFailed(false);
    setView(null);
    void api(scheduleId, {}).then(result => {
      if (!current) return;
      setView(result);
      setTarget(result?.selected ?? '');
    }).catch(() => { if (current) setFailed(true); });
    return () => { current = false; };
  }, [api, scheduleId, updatedAt, open]);

  if (!api) return null;
  const selected = view?.targets.find(group => group.id === target);
  async function save(request: Parameters<Api>[1]) {
    if (!api) return;
    setBusy(true);
    setFailed(false);
    try {
      const result = await api(scheduleId, request);
      setView(result);
      setTarget(result?.selected ?? '');
      if (request.target === null) setOpen(false);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-sm text-[var(--text-secondary)]">
      <Button type="button" variant="secondary" size="sm" aria-expanded={open} disabled={busy} onClick={() => setOpen(!open)}>
        {t('scheduler.feishuGroupControl.open', { defaultValue: 'Feishu group delivery' })}
      </Button>
      {open && view && <>
        {view.selected && <span>{view.authorized
          ? t('scheduler.feishuGroupControl.active', { name: view.name, defaultValue: 'Delivering to {{name}}' })
          : t('scheduler.feishuGroupControl.changed', { defaultValue: 'The plan changed. Confirm delivery again.' })}</span>}
        <select
          className="min-w-0 max-w-full rounded-md border border-[var(--border-default)] bg-[var(--surface-elevated)] px-2 py-1 text-[var(--text-primary)]"
          aria-label={t('scheduler.feishuGroupControl.open', { defaultValue: 'Feishu group delivery' })}
          disabled={busy || !view.targets.length}
          value={selected?.id ?? ''}
          onChange={event => setTarget(event.target.value)}
        >
          <option value="">{view.targets.length
            ? t('scheduler.editor.fields.groupPickerPlaceholder')
            : t('scheduler.feishuGroupControl.empty', { defaultValue: 'No available Feishu groups' })}</option>
          {view.targets.map(group => <option key={group.id} value={group.id}>{group.name} · {group.sender}</option>)}
        </select>
        <Button type="button" variant="secondary" size="sm" disabled={busy || !selected || (view.authorized && view.selected === target)}
          onClick={() => { if (selected) void save({ target: selected.id, confirmation: selected.token }); }}>
          {t('scheduler.feishuGroupControl.confirm', { defaultValue: 'Authorize recurring delivery' })}
        </Button>
        {view.selected && <Button type="button" variant="secondary" size="sm" disabled={busy} onClick={() => void save({ target: null })}>
          {t('scheduler.feishuGroupControl.remove', { defaultValue: 'Remove group' })}
        </Button>}
      </>}
      {open && !view && !failed && <span role="status">{t('scheduler.feishuGroupControl.loading', { defaultValue: 'Loading Feishu groups…' })}</span>}
      {open && failed && <span role="alert">{t('scheduler.feishuConfirmChanged')}</span>}
    </div>
  );
}
