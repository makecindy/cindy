import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BOT_GROUP_MESSAGE_MAX_CHARS, type BotGroupMessageView } from '../../../shared/botGroupChat';
import { useHeldWhileBlockingPrompt } from '@/components/ui/blocking-prompt-hold';
import { Button } from '@/components/ui/button';
import { WINDOW_DRAG_STYLE, WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { handoffHeading, type HandoffAction, type HandoffRow } from './groupHandoffState';

export function HandoffProgress({ row, select }: { row: HandoffRow; select(action: HandoffAction): void }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 py-1 text-sm text-[var(--text-secondary)]">
      <bdi className="max-w-48 truncate font-medium text-[var(--text-primary)]">{row.title}</bdi>
      {row.assigneeName && <bdi className="max-w-36 truncate">{row.assigneeName}</bdi>}
      <span>{t(`bots.groupChat.handoff.state.${row.stage}`)}</span>
      {row.version > 0 && <span className="tabular-nums">v{row.version}</span>}
      {row.actions.map(action => (
        <Button key={action} size="sm" variant="secondary" onClick={() => select(action)}>
          {t(`bots.groupChat.handoff.action.${action}`)}
        </Button>
      ))}
    </div>
  );
}

export interface HandoffSelection {
  action: HandoffAction;
  message: BotGroupMessageView;
  title?: string;
}

export function HandoffDialog({ selection, valid, send, close }: {
  selection: HandoffSelection;
  valid: boolean;
  send(text: string): Promise<void>;
  close(): void;
}) {
  const { t } = useTranslation();
  const open = useHeldWhileBlockingPrompt(true);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const submitting = useRef(false);
  const { message, action } = selection;
  const label = t(`bots.groupChat.handoff.action.${action}`);
  const heading = handoffHeading(action, t(`bots.groupChat.handoff.state.${action}`));
  const needsText = action === 'offer' || action === 'deliver' || action === 'revise' || action === 'publish';
  const text = needsText ? heading + '\n' + draft.trim() : heading;
  const disabled = !valid || busy || (needsText && !draft.trim());
  async function submit() {
    if (disabled || submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await send(text);
      close();
    } catch {
      setFailed(true);
      submitting.current = false;
      setBusy(false);
    }
  }
  return (
    <AlertDialog.Root open={open} onOpenChange={next => { if (!next && !submitting.current) close(); }}>
      <AlertDialog.Portal>
        <AlertDialog.Overlay style={WINDOW_DRAG_STYLE} className="modal-scrim fixed inset-0 z-modal" />
        <AlertDialog.Content style={WINDOW_NO_DRAG_STYLE}
          className="modal-panel fixed left-1/2 top-1/2 z-modal flex max-h-[90vh] w-[calc(100vw-2rem)] max-w-[480px] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 overflow-y-auto p-5 outline-none">
          <AlertDialog.Title className="text-15 font-medium text-[var(--text-primary)]">{label}</AlertDialog.Title>
          <AlertDialog.Description className="text-sm text-[var(--text-secondary)]">
            {t('bots.groupChat.handoff.notice')}
          </AlertDialog.Description>
          {selection.title && <bdi className="line-clamp-2 text-base font-medium text-[var(--text-primary)] [overflow-wrap:anywhere]">{selection.title}</bdi>}
          <div className="max-h-40 shrink-0 overflow-auto whitespace-pre-wrap border-l-2 border-[var(--border-default)] pl-3 text-sm text-[var(--text-description)] [overflow-wrap:anywhere]">
            <bdi className="block font-medium">{message.authorName}</bdi>
            {message.content}
          </div>
          <div className="text-sm font-medium text-[var(--text-primary)]">{heading}</div>
          {needsText && <textarea aria-label={label} rows={5} disabled={busy} value={draft}
            maxLength={BOT_GROUP_MESSAGE_MAX_CHARS - heading.length - 1}
            onChange={event => setDraft(event.target.value)}
            className="shrink-0 resize-y rounded-lg border border-[var(--border-default)] bg-[var(--surface)] p-3 text-base text-[var(--text-primary)]" />}
          {(!valid || failed) && <div role="alert" className="text-sm text-[var(--error-fg)]">
            {t(valid ? 'bots.groupChat.composer.sendFailed' : 'bots.groupChat.handoff.stale')}
          </div>}
          <div className="flex flex-wrap justify-end gap-2">
            <AlertDialog.Cancel asChild><Button variant="secondary" disabled={busy}>{t('bots.cancel')}</Button></AlertDialog.Cancel>
            <Button variant="primary" disabled={disabled} loading={busy} onClick={() => void submit()}>
              {t('bots.groupChat.handoff.send')}
            </Button>
          </div>
        </AlertDialog.Content>
      </AlertDialog.Portal>
    </AlertDialog.Root>
  );
}
