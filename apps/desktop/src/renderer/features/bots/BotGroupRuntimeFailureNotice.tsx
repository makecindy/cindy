import { useTranslation } from 'react-i18next';
import { ErrorNotice } from '@/components/ui/error-notice';
import {
  isBotGroupRuntimeFailureCode,
  readBotGroupRuntimeFailureReason,
  type BotGroupLocalFailureDiagnostic,
} from '../../../shared/botGroupChat';
import { splitBotGroupNoticeLines } from './BotGroupCapabilityNotice';

function formatLocalDiagnosticText(diagnostic: BotGroupLocalFailureDiagnostic): string {
  const meta = [
    `stage=${diagnostic.stage}`,
    ...(diagnostic.httpStatus !== undefined ? [`http=${diagnostic.httpStatus}`] : []),
    ...(diagnostic.errorCode ? [`code=${diagnostic.errorCode}`] : []),
  ].join(' · ');
  return meta ? `[${meta}]\n${diagnostic.summary}` : diagnostic.summary;
}

export function BotGroupRuntimeFailureNotice({
  name,
  code,
  reason,
  diagnostic,
}: {
  name: string;
  code: unknown;
  reason?: unknown;
  diagnostic?: BotGroupLocalFailureDiagnostic;
}) {
  const { t } = useTranslation();
  if (!isBotGroupRuntimeFailureCode(code)) return null;
  const publicReason = readBotGroupRuntimeFailureReason(code, reason);
  const detailText = diagnostic ? formatLocalDiagnosticText(diagnostic) : undefined;
  const { message, description } = splitBotGroupNoticeLines(
    t(publicReason ? `bots.groupChat.notice.runtimeFailureReason.${publicReason}` : `bots.groupChat.notice.runtimeFailure.${code}`, { name }),
  );

  return (
    <ErrorNotice
      role="alert"
      tone="error"
      data-testid="bot-group-runtime-failure-notice"
      className="mx-auto w-full max-w-[560px]"
      message={message}
      description={description}
      details={detailText}
      detailsCopyable
      detailsShowLabel={t('bots.groupChat.notice.runtimeFailureDiagnostic.show')}
      detailsHideLabel={t('bots.groupChat.notice.runtimeFailureDiagnostic.hide')}
      detailsCopyLabel={t('bots.groupChat.notice.runtimeFailureDiagnostic.copy')}
      detailsCopiedLabel={t('bots.groupChat.notice.runtimeFailureDiagnostic.copied')}
    />
  );
}
