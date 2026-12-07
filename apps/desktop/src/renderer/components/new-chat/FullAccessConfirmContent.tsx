import { FolderOpen, Globe, Terminal, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';

const ITEMS: Array<{ key: 'files' | 'commands' | 'network'; icon: LucideIcon }> = [
  { key: 'files', icon: FolderOpen },
  { key: 'commands', icon: Terminal },
  { key: 'network', icon: Globe },
];

export function FullAccessConfirmContent() {
  const { t } = useTranslation();
  return (
    <div>
      <div className="rounded-xl border border-[var(--border-default)]">
        {ITEMS.map(({ key, icon: Icon }, index) => (
          <div
            key={key}
            className={cn(
              'flex items-start gap-2.5 px-3 py-2.5',
              index > 0 && 'border-t border-[var(--border-default)]',
            )}
          >
            <Icon
              size={16}
              className="mt-0.5 shrink-0 text-[var(--text-secondary)]"
              aria-hidden="true"
            />
            <div className="min-w-0">
              <p className="break-words text-13 font-medium leading-5 text-[var(--text-primary)]">
                {t(`newChat.chatInput.fullAccessConfirmation.items.${key}.title`)}
              </p>
              <p className="break-words text-12 leading-[1.5] text-[var(--text-secondary)]">
                {t(`newChat.chatInput.fullAccessConfirmation.items.${key}.description`)}
              </p>
            </div>
          </div>
        ))}
      </div>
      <p className="mt-3 text-12 leading-[1.5] text-[var(--text-tertiary)]">
        {t('newChat.chatInput.fullAccessConfirmation.note')}
      </p>
    </div>
  );
}
