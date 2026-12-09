import { useTranslation } from 'react-i18next';
import {
  botGroupModelRecoveryTarget,
  readBotGroupRuntimeFailureReason,
  type BotGroupMemberView,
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

export function BotGroupRuntimeFailureNotice({ code, name, member, reason, diagnostic }: {
  member?: BotGroupMemberView;
  code: BotGroupRuntimeFailureCode;
  name: string;
  reason?: unknown;
  diagnostic?: BotGroupLocalFailureDiagnostic;
}) {
  const { t } = useTranslation();
  const publicReason = readBotGroupRuntimeFailureReason(code, reason);
  const key = publicReason ? `groupChat.notice.runtimeFailureReason.${publicReason}` : `groupChat.notice.runtimeFailure.${code}`;
  const recovery = code === 'MODEL_UNAVAILABLE' ? botGroupModelRecoveryTarget(member) : undefined;
  const guidanceKey = recovery && recovery !== 'buddy' ? `groupChat.notice.modelUnavailableRecovery.${recovery}` : key;
  const needsComputer = !publicReason && (code === 'IMAGE_INPUT_UNSUPPORTED' || recovery === 'buddy'
    || code === 'AUTH_REQUIRED' || code === 'QUOTA_EXCEEDED'
    || code === 'RATE_LIMITED' || code === 'UPSTREAM_OVERLOADED' || code === 'RUNTIME_TIMEOUT'
    || code === 'REMOTE_DEVICE_LIMIT' || code === 'REMOTE_TOTAL_LIMIT');
  const guidance = t(`${guidanceKey}.details`);
  const baseDetails = needsComputer
    ? `${guidance}\n${t('groupChat.notice.runtimeFailureSetupHint')}`
    : guidance;
  const details = diagnostic
    ? `${baseDetails}\n\n${formatLocalDiagnosticText(diagnostic)}`
    : baseDetails;
  return <ErrorNotice
    testID="botGroup.notice"
    message={t(`${key}.summary`, { name })}
    description={t(`${guidanceKey}.advice`)}
  >
    <AgentErrorDetails message={details} />
  </ErrorNotice>;
}
