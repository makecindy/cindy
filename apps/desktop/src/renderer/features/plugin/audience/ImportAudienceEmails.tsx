import * as Dialog from '@radix-ui/react-dialog';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { VISIBILITY_AUDIENCE_MAX_ITEMS as emailLimit } from '@cindy/plugin-protocol';
import type { AudienceDraft } from '@cindy/plugin-protocol/audience-draft';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/input';
import { pastedTable, previewEmails, readEmailFile } from './audienceEmailImport';

const copy = 'settings.ghosts.audience.picker';

export function AudienceEmailImport({ draft, onCancel, onAdd }: {
  draft: AudienceDraft;
  onCancel: () => void;
  onAdd: (emails: string[]) => void;
}) {
  const { t } = useTranslation();
  const fileInput = useRef<HTMLInputElement>(null);
  const [text, setText] = useState('');
  const [reading, setReading] = useState(false);
  const [failed, setFailed] = useState(false);
  const { added, invalid, duplicates, total } = previewEmails(text, draft);
  const disabled = reading || failed || !added.length || total > emailLimit;

  async function loadFile(file: File) {
    setReading(true);
    setFailed(false);
    try {
      const list = await readEmailFile(file);
      setText(previous => previous ? previous + '\n' + list : list);
    } catch {
      setFailed(true);
    } finally {
      setReading(false);
    }
  }

  return (
    <>
      <Dialog.Title className="text-18 font-medium text-[var(--confirm-title)]">{t(`${copy}.importEmails`)}</Dialog.Title>
      <div className="mt-3 min-h-0 flex-1 space-y-3 overflow-y-auto">
        <p className="text-13 text-[var(--text-secondary)]">{t(`${copy}.importHint`)}</p>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-13 font-medium text-[var(--text-primary)]">{t(`${copy}.pasteEmails`)}</span>
          <input ref={fileInput} type="file" hidden accept=".xlsx,.csv" onChange={event => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void loadFile(file);
          }} />
          <Button variant="secondary" size="sm" loading={reading} onClick={() => fileInput.current?.click()}>
            {t(`${copy}.chooseFile`)}
          </Button>
        </div>
        <Textarea autoFocus rows={6} className="resize-none" spellCheck={false} aria-label={t(`${copy}.pasteEmails`)}
          onPaste={event => {
            let list: string | null;
            try {
              list = pastedTable(event.clipboardData.getData('text/plain'));
            } catch {
              event.preventDefault();
              setFailed(true);
              return;
            }
            if (list === null) return;
            event.preventDefault();
            const input = event.currentTarget;
            const before = input.selectionStart ? '\n' : '';
            const after = input.selectionEnd < input.value.length ? '\n' : '';
            input.setRangeText(before + list + after, input.selectionStart, input.selectionEnd, 'end');
            setText(input.value);
            setFailed(false);
          }}
          disabled={reading} value={text} onChange={value => { setText(value); setFailed(false); }} />
        <p className="text-12 text-[var(--text-secondary)]">{t(`${copy}.fileHint`)}</p>
        {failed && <p role="alert" className="text-13 text-[var(--error-fg)]">{t(`${copy}.importError`)}</p>}
        <p role="status" className="text-13 tabular-nums text-[var(--text-secondary)]">
          {t(`${copy}.importSummary`, { count: added.length, duplicates })}
        </p>
        {total > emailLimit && <p role="alert" className="text-13 text-[var(--error-fg)]">
          {t(`${copy}.emailLimit`, { max: emailLimit, total })}
        </p>}
        {invalid.length > 0 && <p role="alert" className="break-words text-13 text-[var(--error-fg)]">
          {t(`${copy}.invalidEmails`, { count: invalid.length })} {invalid.join(', ')}
        </p>}
        {total <= emailLimit && added.length > 0 && <ul className="break-words text-13 text-[var(--text-primary)]">
          {added.map(email => <li key={email}>{email}</li>)}
        </ul>}
      </div>
      <div className="mt-4 flex shrink-0 justify-end gap-2">
        <Button variant="secondary" palette="confirmation" size="lg" onClick={onCancel}>{t(`${copy}.cancel`)}</Button>
        <Button variant="primary" palette="confirmation" size="lg" disabled={disabled} onClick={() => onAdd(added)}>
          {t(`${copy}.addEmails`, { count: added.length })}
        </Button>
      </div>
    </>
  );
}
