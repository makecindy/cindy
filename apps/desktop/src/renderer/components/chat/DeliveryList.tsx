import { DELIVERY_VISIBLE_LIMIT } from '@cindy/maker-shared';
import { ChevronDown, ChevronUp, Download, RotateCcw } from 'lucide-react';
import { useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { saveChatAttachmentWithToasts } from '@/lib/chatAttachmentSave';
import type { GeneratedFileRef } from '@/lib/generatedFiles';
import { toast } from '@/lib/toast';
import { cn } from '@/lib/utils';
import { useChatSessionFile } from './ChatSessionFileContext';
import { CHAT_FOCUS_CLASS } from './chatChrome';

function SaveDelivery({ file }: { file: GeneratedFileRef }) {
  const { t } = useTranslation();
  const ctx = useChatSessionFile();
  const inFlight = useRef(false);
  const [state, setState] = useState<'idle' | 'saving' | 'failed'>('idle');
  const save = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setState('saving');
    try {
      const result = await saveChatAttachmentWithToasts(ctx, file);
      setState(result === 'failed' ? 'failed' : 'idle');
    } catch {
      setState('failed');
      toast.error(t('chat.userMessage.attachmentSaveFailed'));
    } finally {
      inFlight.current = false;
    }
  };
  const retry = state === 'failed';
  const label = t('chat.userMessage.saveAttachmentAs', { name: file.name });
  const Icon = retry ? RotateCcw : Download;
  return (
    <button
      type="button"
      title={retry ? t('chat.errorBanner.retry') : t('chat.media.saveAs')}
      aria-label={retry ? t('chat.errorBanner.retry') + ' · ' + label : label}
      disabled={state === 'saving'}
      aria-busy={state === 'saving'}
      onClick={() => void save()}
      className={cn(CHAT_FOCUS_CLASS, 'mr-2 grid size-9 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] disabled:cursor-progress disabled:text-[var(--text-disabled)]')}
    >
      <Icon size={17} strokeWidth={1.75} aria-hidden />
    </button>
  );
}

export function DeliveryList({ files, renderFile }: {
  files: readonly GeneratedFileRef[];
  renderFile: (file: GeneratedFileRef) => ReactNode;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const hiddenCount = files.length - DELIVERY_VISIBLE_LIMIT;
  const Toggle = expanded ? ChevronUp : ChevronDown;
  return (
    <div className="w-full max-w-[440px] overflow-hidden rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)]">
      {(expanded ? files : files.slice(0, DELIVERY_VISIBLE_LIMIT)).map((file, index) => (
        <div key={file.path} className="relative flex min-w-0 items-center">
          {index > 0 && <span aria-hidden className="absolute right-3 top-0 left-[60px] h-px bg-[var(--border-default)]" />}
          {renderFile(file)}
          <SaveDelivery file={file} />
        </div>
      ))}
      {hiddenCount > 0 && (
        <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
          className={cn(CHAT_FOCUS_CLASS, 'flex min-h-10 w-full items-center justify-center gap-1 border-t border-[var(--border-default)] text-13 font-medium text-[var(--text-secondary)] hover:bg-[var(--cmd-palette-item-hover)]')}>
          {expanded ? t('chat.generatedFiles.showLess') : t('chat.generatedFiles.showMore', { count: hiddenCount })}
          <Toggle size={14} aria-hidden />
        </button>
      )}
    </div>
  );
}
