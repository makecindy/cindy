import { DELIVERY_VISIBLE_LIMIT } from '@cindy/maker-shared';
import { ChevronDown, ChevronUp, Download, RotateCcw } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { saveDelivery, useDeliverySave } from '@/lib/deliverySaves';
import type { GeneratedFileRef } from '@/lib/generatedFiles';
import { cn } from '@/lib/utils';
import { useChatSessionFile } from './ChatSessionFileContext';
import { CHAT_FOCUS_CLASS } from './chatChrome';

const RING_RADIUS = 11;
const RING_LENGTH = 2 * Math.PI * RING_RADIUS;

function ProgressRing({ percent }: { percent: number }) {
  return (
    <svg width={26} height={26} viewBox="0 0 26 26" fill="none" aria-hidden>
      <circle cx={13} cy={13} r={RING_RADIUS} strokeWidth={2.25} stroke="var(--border-default)" />
      {percent > 0 && (
        <circle cx={13} cy={13} r={RING_RADIUS} strokeWidth={2.25} stroke="currentColor" strokeLinecap="round"
          strokeDasharray={`${(RING_LENGTH * percent) / 100} ${RING_LENGTH}`} transform="rotate(-90 13 13)" />
      )}
      <rect x={9.5} y={9.5} width={7} height={7} rx={1.25} fill="currentColor" />
    </svg>
  );
}

function SaveDelivery({ file }: { file: GeneratedFileRef }) {
  const { t } = useTranslation();
  const ctx = useChatSessionFile();
  const save = useDeliverySave(ctx, file.path);
  const cancel = save?.phase === 'saving' ? save.cancel : undefined;
  const percent = save?.phase === 'saving' ? save.percent ?? 0 : 0;
  const busy = save?.phase === 'saving' || save?.phase === 'canceling';
  const retry = save?.phase === 'failed';
  const label = t('chat.userMessage.saveAttachmentAs', { name: file.name });
  const Icon = retry ? RotateCcw : Download;
  const title = cancel ? t('chat.remoteFile.cancelTransfer') + ' · ' + percent + '%'
    : retry ? t('chat.errorBanner.retry') : t('chat.media.saveAs');
  return (
    <button
      type="button"
      title={title}
      aria-label={cancel ? t('chat.remoteFile.cancelTransfer') + ' · ' + file.name
        : retry ? t('chat.errorBanner.retry') + ' · ' + label : label}
      disabled={busy && !cancel}
      aria-busy={busy}
      onClick={cancel ?? (() => void saveDelivery(ctx, file))}
      className={cn(CHAT_FOCUS_CLASS, 'mr-2 grid size-9 shrink-0 place-items-center rounded-lg text-[var(--text-secondary)] transition-colors hover:bg-[var(--surface-chip)] hover:text-[var(--text-primary)] disabled:cursor-progress disabled:text-[var(--text-disabled)]')}
    >
      {cancel ? <ProgressRing percent={percent} /> : <Icon size={17} strokeWidth={1.75} aria-hidden />}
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
