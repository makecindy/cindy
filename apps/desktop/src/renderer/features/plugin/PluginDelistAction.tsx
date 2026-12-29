import * as Dialog from '@radix-ui/react-dialog';
import { Ellipsis } from 'lucide-react';
import { useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Select } from '@/components/ui/select';
import type { DelistRequest } from '../../../shared/pluginContributionContract';
import type { MyPluginView } from '../../../shared/pluginContributions';

const prefix = 'settings.ghosts.contribution.delist';
const reasons = ['maintenance', 'replacement', 'mistake', 'security', 'other'] as const;

export function PluginDelistAction({ plugin, revision, ready, submit }: {
  plugin: MyPluginView;
  revision: string;
  ready: boolean;
  submit(input: DelistRequest): Promise<void>;
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [choice, setChoice] = useState('');
  const [draft, setDraft] = useState('');
  const reason = choice === 'other' ? draft.trim() : choice && t(`${prefix}.${choice}`);
  const reasonId = useId();
  const writing = useRef(false);

  async function confirm() {
    if (!ready || !reason || writing.current) return;
    writing.current = true;
    setBusy(true);
    try {
      await submit({ pluginId: plugin.pluginId, reason, expectedListingRevision: revision,
        idempotencyKey: crypto.randomUUID() });
    } finally {
      writing.current = false;
      setBusy(false);
      setOpen(false);
    }
  }

  return <>
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="secondary" size="lg" disabled={!ready} aria-label={t(`${prefix}.more`)}><Ellipsis size={16} aria-hidden /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem variant="danger" onSelect={() => { setChoice(''); setDraft(''); setOpen(true); }}>
          {t(`${prefix}.action`)}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    <Dialog.Root open={open} onOpenChange={value => { if (!writing.current) setOpen(value); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onInteractOutside={event => event.preventDefault()}
          className="modal-panel fixed left-1/2 top-1/2 z-modal flex max-h-[86dvh] w-[calc(100vw-32px)] max-w-md -translate-x-1/2 -translate-y-1/2 flex-col gap-4 overflow-y-auto p-6"
        >
          <div>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">{t(`${prefix}.action`)}</Dialog.Title>
            <p className="mt-2 text-14 font-medium [overflow-wrap:anywhere]">{plugin.market.name ?? plugin.pluginId} · {plugin.market.version}</p>
            <p className="text-12 text-[var(--text-tertiary)] [overflow-wrap:anywhere]">{plugin.pluginId}</p>
          </div>
          <Dialog.Description className="text-14 leading-relaxed text-[var(--confirm-desc)]">
            {t(`${prefix}.impact`)}
          </Dialog.Description>
          <div className="grid gap-2 text-14">
            <label htmlFor={reasonId}>{t(`${prefix}.reason`)}</label>
            <Select id={reasonId} label={t(`${prefix}.reason`)} placeholder={t(`${prefix}.selectReason`)}
              width="full" aria-required disabled={busy} value={choice} onValueChange={setChoice}
              options={reasons.map(value => ({ value, label: t(`${prefix}.${value}`) }))} />
            {choice === 'other' && (
              <textarea rows={3} disabled={busy} maxLength={500} value={draft} required
                onChange={event => setDraft(event.target.value)} aria-label={t(`${prefix}.other`)}
                placeholder={t(`${prefix}.placeholder`)}
                className="resize-none rounded-lg border border-[var(--border-default)] bg-[var(--surface)] p-3 text-14" />
            )}
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Dialog.Close asChild><Button variant="secondary" disabled={busy}>{t('settings.ghosts.publish.cancel')}</Button></Dialog.Close>
            <Button tone="danger-solid" disabled={!ready || !reason || busy} loading={busy} onClick={() => void confirm()}>{t(`${prefix}.confirm`)}</Button>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  </>;
}
