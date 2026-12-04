import { useTranslation } from 'react-i18next';
import {
  readBotGroupRuntimeFailureReason,
  type BotGroupLocalFailureDiagnostic,
  type BotGroupRuntimeFailureCode,
} from '@cindy/maker-shared/botGroupChat';
import { ErrorNotice } from '@/components/ErrorNotice';
import { AgentErrorDetails } from './AgentErrorDetails';

function formatLocalDiagnosticText(diagnostic: BotGroupLocalFailureDiagnostic): string {
  const meta = [
    `stage=${diagnostic.stage}`,
    ...(diagnostic.httpStatus !== undefined ? [`http=${diagnostic.httpStatus}`] : []),
    ...(diagnostic.errorCode ? [`code=${diagnostic.errorCode}`] : []),
  ].join(' · ');
  return meta ? `[${meta}]\n${diagnostic.summary}` : diagnostic.summary;
}

/** Group failures expose public categories; redacted executor diagnostics are attached locally on the executor only. */
export function BotGroupRuntimeFailureNotice({ code, name, reason, diagnostic }: {
  code: BotGroupRuntimeFailureCode;
  name: string;
  reason?: unknown;
  diagnostic?: BotGroupLocalFailureDiagnostic;
}) {
  const { t } = useTranslation();
  const publicReason = readBotGroupRuntimeFailureReason(code, reason);
  const key = publicReason ? `groupChat.notice.runtimeFailureReason.${publicReason}` : `groupChat.notice.runtimeFailure.${code}`;
  const needsComputer = !publicReason && (code === 'IMAGE_INPUT_UNSUPPORTED' || code === 'MODEL_UNAVAILABLE'
    || code === 'AUTH_REQUIRED' || code === 'QUOTA_EXCEEDED'
    || code === 'RATE_LIMITED' || code === 'UPSTREAM_OVERLOADED' || code === 'RUNTIME_TIMEOUT'
    || code === 'REMOTE_DEVICE_LIMIT' || code === 'REMOTE_TOTAL_LIMIT');
  const guidance = t(`${key}.details`);
  const baseDetails = needsComputer
    ? `${guidance}\n${t('groupChat.notice.runtimeFailureSetupHint')}`
    : guidance;
  const details = diagnostic
    ? `${baseDetails}\n\n${formatLocalDiagnosticText(diagnostic)}`
    : baseDetails;
  return <ErrorNotice
    testID="botGroup.notice"
    message={t(`${key}.summary`, { name })}
    description={t(`${key}.advice`)}
  >
    <AgentErrorDetails message={details} />
  </ErrorNotice>;
}
