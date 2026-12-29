import { useId, useRef, useState, type FormEvent } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';
import { useNavigate } from 'react-router-dom';

import { imEntrancePluginSettingsRoute } from '@/components/settings/ImPluginEntrances';
import { Button } from '@/components/ui/button';
import { FormField } from '@/components/ui/form-field';
import { Input } from '@/components/ui/input';
import { cn } from '@/lib/utils';
import { extractIpcError } from '@/utils/ipcError';
import {
  isPluginImExternalId,
  isPluginImSenderId,
  type BotImConnectionListPayload,
  type BotImPluginConnectionView,
  type BotImPluginPairingCandidate,
} from '../../../shared/botImConnection';
import { bindBotImPluginConnection, type BotImConnectionApi } from './botImConnectionClient';
import { useBotTranslation } from './botPronounContext';

function matchesCandidate(
  candidate: BotImPluginPairingCandidate,
  senderId: string,
  routeKey: string,
): boolean {
  return candidate.senderId === senderId && candidate.routeKey === routeKey;
}

export function BotImPluginBindDialog({
  api,
  botId,
  botName,
  pluginId,
  platform,
  available,
  editing,
  pairingCandidates = [],
  onApplied,
  onClose,
}: {
  api: BotImConnectionApi | null;
  botId: string;
  botName: string;
  pluginId: string;
  platform: string;
  available: boolean;
  editing?: Pick<BotImPluginConnectionView, 'id' | 'ownerSenderId' | 'ownerRouteKey'>;
  pairingCandidates?: BotImPluginPairingCandidate[];
  onApplied: (next: BotImConnectionListPayload) => void;
  onClose: () => void;
}) {
  const { t } = useBotTranslation();
  const navigate = useNavigate();
  const privateAccessHintId = useId();
  const initialSender = editing?.ownerSenderId ?? '';
  const initialRoute = editing?.ownerRouteKey ?? '';
  const hasCandidates = pairingCandidates.length > 0;
  const initialMatchesCandidate =
    Boolean(initialSender && initialRoute) &&
    pairingCandidates.some((item) => matchesCandidate(item, initialSender, initialRoute));

  const [sender, setSender] = useState(initialSender);
  const [route, setRoute] = useState(initialRoute);
  const [manualOpen, setManualOpen] = useState(
    !hasCandidates || (Boolean(initialSender || initialRoute) && !initialMatchesCandidate),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submitting = useRef(false);

  const ownerSenderId = sender.trim();
  const ownerRouteKey = route.trim();
  const incomplete = Boolean(ownerSenderId) !== Boolean(ownerRouteKey);
  const invalidPair =
    !!ownerSenderId &&
    !!ownerRouteKey &&
    (!isPluginImSenderId(ownerSenderId) || !isPluginImExternalId(ownerRouteKey));
  const canSubmit = available && !incomplete && !invalidPair && !busy;
  const feedback = !available
    ? t('bots.channels.plugin.bind.unavailable')
    : incomplete
      ? t('bots.channels.plugin.bind.pairRequired')
      : invalidPair
        ? t('bots.channels.plugin.bind.invalid')
        : error;

  const showManualFields = !hasCandidates || manualOpen;
  const noneSelected = !ownerSenderId && !ownerRouteKey;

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
        ...(editing ? { connectionId: editing.id } : {}),
        ...(ownerSenderId && ownerRouteKey ? { ownerSenderId, ownerRouteKey } : {}),
      });
      onApplied(next);
      onClose();
    } catch (failure) {
      setError(
        extractIpcError(failure)?.code === 'INVALID_PARAMS'
          ? t('bots.channels.plugin.bind.invalid')
          : t(editing ? 'bots.channels.plugin.edit.failed' : 'bots.channels.plugin.bind.failed', {
              platform,
            }),
      );
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !submitting.current) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (submitting.current) event.preventDefault();
          }}
          className="modal-panel fixed inset-0 z-modal-raised m-auto flex h-fit max-h-[85vh] w-[min(480px,calc(100vw-32px))] flex-col p-4 outline-none"
        >
          <form className="flex min-h-0 flex-col" onSubmit={(event) => void submit(event)}>
            <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)] [overflow-wrap:anywhere]">
              {editing
                ? t('bots.channels.plugin.edit.title', { platform })
                : t('bots.channels.plugin.bind.title', { platform, name: botName })}
            </Dialog.Title>
            <Dialog.Description className="mt-2 text-13 leading-[1.5] text-[var(--confirm-desc)]">
              {editing
                ? t('bots.channels.plugin.edit.description')
                : t('bots.channels.plugin.bind.description', { name: botName })}
            </Dialog.Description>
            <div className="-mx-1 mt-4 flex min-h-0 flex-col gap-3 overflow-y-auto px-1 pb-1">
              <p id={privateAccessHintId} className="text-12 leading-[1.5] text-[var(--text-secondary)]">
                {t('bots.channels.plugin.bind.privateAccess', { name: botName })}
              </p>

              {hasCandidates ? (
                <div className="flex flex-col gap-1.5" role="radiogroup" aria-describedby={privateAccessHintId} aria-label={t('bots.channels.plugin.bind.candidatesLabel')}>
                  <span className="text-12 font-medium text-[var(--text-secondary)]">
                    {t('bots.channels.plugin.bind.candidatesLabel')}
                  </span>
                  {pairingCandidates.map((candidate) => {
                    const selected = matchesCandidate(candidate, ownerSenderId, ownerRouteKey);
                    return (
                      <button
                        key={`${candidate.senderId}:${candidate.routeKey}`}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        disabled={busy}
                        onClick={() => {
                          setError(null);
                          setSender(candidate.senderId);
                          setRoute(candidate.routeKey);
                        }}
                        className={cn(
                          'flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-left transition-colors',
                          selected
                            ? 'border-[var(--text-primary)] bg-[var(--surface-hover)] text-[var(--text-primary)]'
                            : 'border-[var(--border-default)] bg-[var(--surface)] text-[var(--text-primary)] hover:bg-[var(--surface-hover)]',
                        )}
                      >
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-13 font-medium">{candidate.label}</span>
                          <span className="block truncate font-mono text-11 text-[var(--text-tertiary)]">
                            {candidate.senderId}
                          </span>
                        </span>
                        <span
                          aria-hidden
                          className={cn(
                            'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                            selected
                              ? 'border-[var(--text-primary)] bg-[var(--text-primary)] text-[var(--surface)]'
                              : 'border-[var(--border-default)]',
                          )}
                        >
                          {selected ? <Check size={11} strokeWidth={2.5} /> : null}
                        </span>
                      </button>
                    );
                  })}
                  <button
                    type="button"
                    role="radio"
                    aria-checked={noneSelected}
                    disabled={busy}
                    onClick={() => {
                      setError(null);
                      setSender('');
                      setRoute('');
                    }}
                    className={cn(
                      'flex w-full items-center justify-between gap-3 rounded-lg border px-3 py-2 text-left text-12 transition-colors',
                      noneSelected
                        ? 'border-[var(--text-primary)] bg-[var(--surface-hover)] text-[var(--text-primary)]'
                        : 'border-[var(--border-default)] bg-[var(--surface)] text-[var(--text-secondary)] hover:bg-[var(--surface-hover)]',
                    )}
                  >
                    <span className="truncate">{t('bots.channels.plugin.bind.noPrivateAccess')}</span>
                    <span
                      aria-hidden
                      className={cn(
                        'flex h-4 w-4 shrink-0 items-center justify-center rounded-full border',
                        noneSelected
                          ? 'border-[var(--text-primary)] bg-[var(--text-primary)] text-[var(--surface)]'
                          : 'border-[var(--border-default)]',
                      )}
                    >
                      {noneSelected ? <Check size={11} strokeWidth={2.5} /> : null}
                    </span>
                  </button>
                </div>
              ) : null}

              <div className="flex flex-wrap items-center gap-2">
                {hasCandidates ? (
                  <Button
                    type="button"
                    variant="secondary"
                    tone="quiet"
                    size="sm"
                    disabled={busy}
                    onClick={() => setManualOpen((prev) => !prev)}
                  >
                    {manualOpen ? <ChevronUp size={13} aria-hidden /> : <ChevronDown size={13} aria-hidden />}
                    {t(
                      manualOpen
                        ? 'bots.channels.plugin.bind.hideManualToggle'
                        : 'bots.channels.plugin.bind.manualToggle',
                    )}
                  </Button>
                ) : null}
                <Button
                  type="button"
                  variant="secondary"
                  tone="quiet"
                  size="sm"
                  disabled={busy}
                  onClick={() => {
                    onClose();
                    navigate(imEntrancePluginSettingsRoute(pluginId));
                  }}
                >
                  {t('bots.channels.plugin.bind.openSettings')}
                </Button>
              </div>

              {showManualFields ? (
                <>
                  <FormField label={t('bots.channels.plugin.bind.senderLabel')} describedBy={privateAccessHintId}>
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        value={sender}
                        onChange={setSender}
                        disabled={busy}
                        placeholder={t('bots.channels.plugin.bind.senderPlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    )}
                  </FormField>
                  <FormField label={t('bots.channels.plugin.bind.routeLabel')} describedBy={privateAccessHintId}>
                    {(control) => (
                      <Input
                        {...control}
                        mono
                        value={route}
                        onChange={setRoute}
                        disabled={busy}
                        placeholder={t('bots.channels.plugin.bind.routePlaceholder')}
                        autoComplete="off"
                        spellCheck={false}
                      />
                    )}
                  </FormField>
                </>
              ) : null}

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
                {t(editing ? 'bots.channels.plugin.edit.action' : 'bots.channels.plugin.bind.action')}
              </Button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
