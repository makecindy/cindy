import { useId, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';

import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { extractIpcError } from '@/utils/ipcError';
import { isPluginImExternalId, type BotImConnectionListPayload } from '../../../shared/botImConnection';
import { bindBotImPluginConnection, type BotImConnectionApi } from './botImConnectionClient';
import { useBotTranslation } from './botPronounContext';

export function BotImPluginBindDialog({ api, botId, botName, pluginId, platform, available, onApplied, onClose }: {
  api: BotImConnectionApi | null;
  botId: string;
  botName: string;
  pluginId: string;
  platform: string;
  available: boolean;
  onApplied: (next: BotImConnectionListPayload) => void;
  onClose: () => void;
}) {
  const { t } = useBotTranslation();
  const privateAccessHintId = useId();
  const [sender, setSender] = useState('');
  const [route, setRoute] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);
  const ownerSenderId = sender.trim();
  const ownerRouteKey = route.trim();
  const incomplete = Boolean(ownerSenderId) !== Boolean(ownerRouteKey);
  const invalidPair = !!ownerSenderId && !!ownerRouteKey &&
    (!isPluginImExternalId(ownerSenderId) || !isPluginImExternalId(ownerRouteKey));
  const canSubmit = available && !incomplete && !invalidPair && !busy;
  const feedback = !available ? t('bots.channels.plugin.bind.unavailable')
    : incomplete ? t('bots.channels.plugin.bind.pairRequired')
    : invalidPair ? t('bots.channels.plugin.bind.invalid') : error;

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!canSubmit || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await bindBotImPluginConnection(api, {
        botId,
        pluginId,
        ...(ownerSenderId && ownerRouteKey ? { ownerSenderId, ownerRouteKey } : {}),
      });
      onApplied(next);
      onClose();
    } catch (failure) {
      setError(extractIpcError(failure)?.code === 'INVALID_PARAMS'
        ? t('bots.channels.plugin.bind.invalid')
        : t('bots.channels.plugin.bind.failed', { platform }));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open && !submitting.current) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => { if (submitting.current) event.preventDefault(); }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(480px,calc(100vw-32px))] flex-col p-4 outline-none"
        >
          <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)] [overflow-wrap:anywhere]">
              {t('bots.channels.plugin.bind.title', { platform, name: botName })}
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">
              {t('bots.channels.plugin.bind.description', { name: botName })}
            </Dialog.Description>
            <div className="-mx-1 mt-4 flex min-h-0 flex-col gap-3 overflow-y-auto px-1 pb-1">
              <p id={privateAccessHintId} className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                {t('bots.channels.plugin.bind.privateAccess', { name: botName })}
              </p>
              <FormField label={t('bots.channels.plugin.bind.senderLabel')} describedBy={privateAccessHintId}>
                {(control) => <Input {...control} mono value={sender} onChange={setSender} disabled={busy}
                  placeholder={t('bots.channels.plugin.bind.senderPlaceholder')} autoComplete="off" spellCheck={false} />}
              </FormField>
              <FormField label={t('bots.channels.plugin.bind.routeLabel')} describedBy={privateAccessHintId}>
                {(control) => <Input {...control} mono value={route} onChange={setRoute} disabled={busy}
                  placeholder={t('bots.channels.plugin.bind.routePlaceholder')} autoComplete="off" spellCheck={false} />}
              </FormField>
              {feedback ? (
                <p role="alert" className="text-12 text-[var(--error-fg)]">
                  {feedback}
                </p>
              ) : null}
            </div>
            <div className="mt-5 flex shrink-0 flex-wrap justify-end gap-2.5">
              <Dialog.Close asChild>
                <Button type="button" variant="secondary" palette="confirmation" size="lg" disabled={busy}>
                  {t('bots.cancel')}
                </Button>
              </Dialog.Close>
              <Button type="submit" variant="cta" palette="confirmation" size="lg" loading={busy} disabled={!canSubmit}>
                {t('bots.channels.plugin.bind.action')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
