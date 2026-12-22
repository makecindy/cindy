import { useTranslation } from 'react-i18next';
import { NoticeExplainPopover } from '@/components/ui/notice-explain-popover';
import { buildChatErrorExplain } from '@/lib/chatErrorExplain';

export function FailedSamplingNotice() {
  const { t } = useTranslation();

  return (
    <div
      className="mb-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-13 font-normal leading-[1.384615] text-[var(--text-secondary)]"
      data-testid="message-failed-sampling"
    >
      <span>{t('chat.failedSamplingAttempt')}</span>
      <NoticeExplainPopover
        variant="inline"
        content={buildChatErrorExplain('failedSamplingAttempt', t)}
      />
    </div>
  );
}
