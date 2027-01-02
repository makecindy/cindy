import { ACP_ACTION_REQUIRED_REASON, ACP_POLICY_REFUSAL_REASON } from '@cindy/maker-shared/error-redaction';
import { pluginEngineHarnessName } from '@cindy/maker-shared/branding';
import type { MobilePluginEngine } from './pluginEngines';
import { useBoundByokLoginMessage } from './boundByokLogin';
import { ErrorNotice, ErrorNoticeAction } from '@/components/ErrorNotice';
import { isProviderSafetyRefusalError } from '@cindy/maker-shared/error-redaction';
import { AgentErrorDetails } from './AgentErrorDetails';
import { resolveMobileErrorExplain } from './chatErrorExplain';
import { NoticeExplainButton } from './NoticeExplainSheet';
import { localizeAgentError } from './agentErrorI18n';
import { ReadableHistoryRecovery } from './ReadableHistoryRecovery';
import { StyleSheet, View } from 'react-native';
import { useTranslation } from 'react-i18next';
import type { SessionTailBannerState } from '@/session/sessionTailBannerModel';
import type { ErrorDiagnosisSource } from '@/session/errorDiagnosisPrompt';

import { spacing } from '@/theme/tokens';

export interface SessionTailBannerProps {
  boundByokLoginEngine?: MobilePluginEngine | null;
  state: NonNullable<SessionTailBannerState>;
  busy?: boolean;
  providerId?: string | null;
  providerName?: string | null;
  onRecoverHistory?: () => void;
  onDiagnose?: (error: ErrorDiagnosisSource) => void;
  providerGroupSwitchOffer?: { label: string; onPress(): void } | null;
  modelGroupSwitchOffer?: { label: string; onPress(): void } | null;
  reserveOffer?: { message: string; onPress(): void } | null;
  onSwitchModelAndRetry?: () => void;
  modelSwitchedSinceRefusal?: boolean;
  onContinue(): void;
  onDismiss(): void;
}

export function SessionTailBanner({
  boundByokLoginEngine,
  state,
  busy,
  providerId,
  providerName,
  onContinue,
  onDismiss,
  onRecoverHistory,
  onDiagnose,
  modelGroupSwitchOffer,
  providerGroupSwitchOffer,
  reserveOffer,
  onSwitchModelAndRetry,
  modelSwitchedSinceRefusal,
}: SessionTailBannerProps) {
  const { t } = useTranslation();
  const pluginLoginMessage = useBoundByokLoginMessage(
    boundByokLoginEngine,
    state.kind === 'error-tail' ? state.reason : undefined,
    state.kind === 'error-tail' ? state.rawError : undefined,
    state.kind === 'error-tail' ? state.providerId ?? providerId : providerId,
  );
  const isInterrupted =
    state.kind === 'interrupted' || state.continueKind === 'interrupted';
  const isPolicyRefusal = state.kind === 'error-tail' && state.reason === ACP_POLICY_REFUSAL_REASON;
  const policyRefusalMessage = isPolicyRefusal
    ? (state.rawError?.trim() || t('session.tail.acpPolicyRefusal'))
    : null;
  const actionRequiredMessage = state.kind === 'error-tail' && state.reason === ACP_ACTION_REQUIRED_REASON && state.rawError
    ? localizeAgentError(state.reason, null, state.rawError, undefined, undefined, {
        actionRequired: state.actionRequired,
        ...(boundByokLoginEngine && (!state.providerId || state.providerId === boundByokLoginEngine.providerId)
          ? { pluginEngineName: pluginEngineHarnessName(boundByokLoginEngine) } : {}),
      })
    : null;
  const namedError = state.kind === 'error-tail' && state.rawError && providerName
    ? localizeAgentError(state.reason, null, state.rawError, undefined, undefined, {
        providerId: state.providerId ?? providerId,
        providerName,
        retry: state.retryable,
      })
    : null;
  const text =
    policyRefusalMessage ?? actionRequiredMessage ?? reserveOffer?.message ?? (state.kind === 'error-tail' && state.continueKind === 'error'
      ? state.summaryKey
        ? t(state.summaryKey)
        : namedError?.includes(providerName ?? '\0') ? namedError : state.text
      : t('session.tail.interrupted'));
  const errorExplain =
    state.kind === 'error-tail' && state.rawError && !isInterrupted && state.reason !== ACP_ACTION_REQUIRED_REASON && !isPolicyRefusal
      ? resolveMobileErrorExplain(
          {
            message: state.rawError,
            reason: state.reason,
            providerId: state.providerId ?? providerId,
            providerName,
          },
          t,
        )
      : null;
  const isProviderSafetyRefusal =
    state.kind === 'error-tail'
    && state.continueKind === 'error'
    && isProviderSafetyRefusalError(state.rawError ?? '', state.reason ?? undefined);
  const safetyRefusalNeedsModelSwitch = isProviderSafetyRefusal && !modelSwitchedSinceRefusal;
  const showContinue =
    !isPolicyRefusal
    && (state.kind === 'interrupted'
      || (isProviderSafetyRefusal ? Boolean(modelSwitchedSinceRefusal) : state.retryable));
  const showSwitchModelAndRetry = safetyRefusalNeedsModelSwitch && Boolean(onSwitchModelAndRetry);
  const effectiveProviderGroupSwitchOffer = isPolicyRefusal || isProviderSafetyRefusal ? null : providerGroupSwitchOffer;
  const switchOffer = isPolicyRefusal ? null : (effectiveProviderGroupSwitchOffer ?? modelGroupSwitchOffer);
  const actions = (
    <>
      {reserveOffer ? (
        <ErrorNoticeAction
          primary
          disabled={busy}
          busy={busy}
          label={t('models.reserve.use')}
          onPress={reserveOffer.onPress}
          testID="session.tailBanner.useReserve"
        />
      ) : null}
      {switchOffer ? (
        <ErrorNoticeAction
          primary
          disabled={busy}
          busy={busy}
          label={switchOffer.label}
          onPress={switchOffer.onPress}
          testID={effectiveProviderGroupSwitchOffer ? "session.tailBanner.providerGroupSwitch" : "session.tailBanner.modelGroupSwitch"}
        />
      ) : null}
      {showSwitchModelAndRetry && onSwitchModelAndRetry ? (
        <ErrorNoticeAction
          primary={!switchOffer}
          disabled={busy}
          busy={busy}
          label={t('session.tail.switchModelAndRetry')}
          onPress={onSwitchModelAndRetry}
          testID="session.tailBanner.switchModelAndRetry"
        />
      ) : null}
      {showContinue ? (
        <ErrorNoticeAction
          primary={!switchOffer && !reserveOffer}
          disabled={busy}
          busy={busy}
          label={t('session.tail.continueTask')}
          onPress={onContinue}
          testID="session.tailBanner.continue"
        />
      ) : null}
      {onRecoverHistory ? (
        <ReadableHistoryRecovery onRecover={onRecoverHistory} busy={busy} />
      ) : null}
    </>
  );
  return (
    <ErrorNotice
      style={styles.box}
      testID="session.tailBanner"
      message={pluginLoginMessage ?? text}
      messageTestID="session.tailBanner.text"
      description={
        onRecoverHistory
          ? t('session.tail.readableHistoryRecoveryDescription')
          : undefined
      }
      onDismiss={onDismiss}
      dismissLabel={t('session.tail.dismissNotice')}
      dismissTestID="session.tailBanner.dismiss"
      dismissDisabled={busy}
      dismissBusy={busy}
    >
      {!pluginLoginMessage && state.kind === 'error-tail' && state.rawError && !isInterrupted ? (
        <AgentErrorDetails
          message={state.rawError}
          actions={actions}
          explainButton={errorExplain ? <NoticeExplainButton content={errorExplain} /> : undefined}
          onDiagnose={
            onDiagnose
              ? () => onDiagnose({ message: text, details: state.rawError ?? '', reason: state.reason })
              : undefined
          }
        />
      ) : (
        <View style={styles.actions}>{actions}</View>
      )}
    </ErrorNotice>
  );
}

const styles = StyleSheet.create({
  box: { marginTop: spacing.sm, width: '100%' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing.md },
});
