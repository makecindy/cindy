import { useTranslation } from 'react-i18next';
import { ErrorNotice } from '@/components/ui/error-notice';
import { isBotGroupCapabilityNoticeCode } from '../../../shared/botGroupChat';

export function splitBotGroupNoticeLines(text: string): { message: string; description?: string } {
  const breakIndex = text.indexOf('\n');
  if (breakIndex < 0) return { message: text };
  const message = text.slice(0, breakIndex).trim();
  const description = text.slice(breakIndex + 1).trim();
  return description ? { message, description } : { message };
}

export function BotGroupCapabilityNotice({ name, code }: { name: string; code: unknown }) {
  const { t } = useTranslation();
  if (!isBotGroupCapabilityNoticeCode(code)) return null;
  const { message, description } = splitBotGroupNoticeLines(t(`bots.groupChat.notice.capability.${code}`, { name }));
  return (
    <ErrorNotice
      role="status"
      tone="warning"
      data-testid="bot-group-capability-notice"
      className="mx-auto w-full max-w-[560px]"
      message={message}
      description={description}
    />
  );
}
