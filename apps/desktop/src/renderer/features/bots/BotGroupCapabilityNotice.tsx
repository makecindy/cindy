import { useTranslation } from 'react-i18next';
import { isBotGroupCapabilityNoticeCode } from '../../../shared/botGroupChat';

export function BotGroupCapabilityNotice({ name, code }: { name: string; code: unknown }) {
  const { t } = useTranslation();
  if (!isBotGroupCapabilityNoticeCode(code)) return null;
  return <p className="mx-auto max-w-[560px] whitespace-pre-line text-center text-13 leading-5 text-[var(--text-primary)]">
    {t(`bots.groupChat.notice.capability.${code}`, { name })}
  </p>;
}
