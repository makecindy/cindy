import { useTranslation } from 'react-i18next';

import { useProviderShareReceived } from './providerShareStore';
import { useReceivedShareNotes } from './receivedShareNotes';

const MAX_NAMES = 3;

function joinHeadNames(names: readonly string[], locale: string): string {
  const separator = /^(zh|ja)\b/i.test(locale) ? '、' : ', ';
  return names.join(separator);
}

export function ProviderShareUnreachableNote() {
  const { t, i18n } = useTranslation();
  const { unreachable } = useProviderShareReceived();
  const notes = useReceivedShareNotes(!!unreachable);
  if (!unreachable) return null;
  const locale = i18n?.language || 'en';
  const names = [...new Set(unreachable.map((share) => notes.get(share.shareId) || share.owner.displayName))];
  const text = unreachable.length === 1
    ? t('providerShare.picker.unreachableNoteSingle', { name: names[0] })
    : names.length > MAX_NAMES
      ? t('providerShare.picker.unreachableNoteMany', {
          names: joinHeadNames(names.slice(0, MAX_NAMES), locale),
          total: names.length,
          count: names.length - MAX_NAMES,
        })
      : t('providerShare.picker.unreachableNote', {
          names: new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(names),
        });
  return (
    <div
      role="status"
      className="w-0 min-w-full shrink-0 break-words border-b border-[var(--model-dropdown-border)] px-3 py-2 text-13 text-[var(--text-secondary)]"
    >
      {text}
    </div>
  );
}
