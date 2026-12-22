import { Button } from '@/components/ui/button';

import { ExternalLink, Unlink } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { cn } from '@/lib/utils';
import { VendorIcon, agentKindToVendor } from '@/components/sidebar/VendorIcon';
import type { SessionReference } from '../../../../shared/sessionReference';

export interface BoundSessionCardProps {
  sessionId: string;
  onUnbind?: () => void;
  onOpen: () => void;
  reference?: SessionReference;
}

export function BoundSessionCard({ sessionId, onUnbind, onOpen, reference }: BoundSessionCardProps) {
  const { t } = useTranslation();
  const unavailable = reference?.state === 'deleted' || reference?.state === 'missing';
  const title =
    (unavailable ? t('scheduler.editor.runSession.card.deleted') : reference?.title?.trim()) ||
    t('scheduler.editor.runSession.card.fallbackTitle', { id: sessionId.slice(0, 8) });

  return (
    <div
      className={cn(
        'flex items-center gap-2.5 rounded-lg px-3 py-2',
        'border border-[var(--cmd-palette-border)] bg-[var(--chat-input-chip-bg)]',
      )}
    >
      <VendorIcon vendor={agentKindToVendor(reference?.agentKind)} size={13} />
      <span className="min-w-0 flex-1 truncate text-13 font-medium text-[var(--msg-assistant-text)]" title={title}>
        {title}
      </span>
      <span className="hidden min-w-0 shrink-[2] truncate text-xs text-[var(--cmd-palette-item-meta)] sm:inline">
        {t(
          unavailable
            ? 'scheduler.editor.runSession.card.deletedPersistentNote'
            : 'scheduler.editor.runSession.card.persistentNote',
        )}
      </span>
      {!unavailable && (
        <Button
          variant="secondary"
          size="sm"
          compact
          tone="quiet"
          type="button"
          onClick={onOpen}
          title={t('scheduler.editor.runSession.card.open')}
        >
          <ExternalLink size={12} strokeWidth={1.75} aria-hidden />
          {t('scheduler.editor.runSession.card.open')}
        </Button>
      )}
      {onUnbind && (
        <Button
          variant="secondary"
          size="sm"
          compact
          tone="quiet"
          type="button"
          onClick={onUnbind}
          title={t('scheduler.editor.runSession.card.unbind')}
        >
          <Unlink size={12} strokeWidth={1.75} aria-hidden />
          {t('scheduler.editor.runSession.card.unbind')}
        </Button>
      )}
    </div>
  );
}
