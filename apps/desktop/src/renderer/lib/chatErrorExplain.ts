import type { TFunction } from 'i18next';
import type { NoticeExplainContent } from '@/components/ui/notice-explain-popover';

export type ChatErrorExplainKind =
  | 'providerSafetyRefusal'
  | 'overload'
  | 'streamInterrupted'
  | 'upstreamStatus'
  | 'modelAccessDenied'
  | 'providerQuotaExceeded'
  | 'usageLimit'
  | 'encryptedContent'
  | 'failedSamplingAttempt';

const CINDY_GATEWAY_NAME_RE = /^cindy(?:\s+ai)?(?:\s*·.*)?$/i;

export function formatUsageLimitResetAt(resetAtMs: number | null | undefined, locale?: string): string | null {
  if (!resetAtMs || !Number.isFinite(resetAtMs)) return null;
  const date = new Date(resetAtMs);
  if (!Number.isFinite(date.getTime())) return null;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(date);
}

export function resolveExternalErrorProviderName({
  providerId,
  providerName,
  providers,
}: {
  providerId?: string | null;
  providerName?: string | null;
  providers?: readonly { id: string; name?: string | null; auth?: { native?: string } }[];
}): string | undefined {
  const id = providerId?.trim() || null;
  if (id === 'xd') return undefined;

  if (id === 'anthropic') return 'Anthropic';
  if (id === 'openai') return 'OpenAI';

  if (id && providers?.length) {
    const matched = providers.find((item) => item.id === id);
    if (matched) {
      if (matched.auth?.native === 'claude') return 'Anthropic';
      if (matched.auth?.native === 'codex') return 'OpenAI';
      const trimmed = matched.name?.trim();
      if (trimmed && !CINDY_GATEWAY_NAME_RE.test(trimmed)) return trimmed;
      return undefined;
    }
  }

  const explicit = providerName?.trim();
  if (explicit && !CINDY_GATEWAY_NAME_RE.test(explicit)) return explicit;
  return undefined;
}

export function buildChatErrorExplain(
  kind: ChatErrorExplainKind,
  t: TFunction,
  options?: { providerName?: string; status?: string },
): NoticeExplainContent {
  const provider = options?.providerName?.trim() || undefined;
  const status = options?.status;
  const vars: Record<string, string> = {
    ...(provider ? { provider } : {}),
    ...(status ? { status } : {}),
  };

  const prefix = `chat.errorExplain.${kind}`;
  const summaryKey =
    kind !== 'failedSamplingAttempt' && provider
      ? `${prefix}.summaryWithProvider`
      : `${prefix}.summary`;

  return {
    title: t(`${prefix}.title`, vars),
    summary: t(summaryKey, vars),
    causesTitle: t('chat.modelMismatch.infoCausesTitle'),
    causes: [t(`${prefix}.cause1`, vars), t(`${prefix}.cause2`, vars)],
    actionsTitle: t('chat.modelMismatch.infoActionsTitle'),
    actions: [t(`${prefix}.action1`, vars), t(`${prefix}.action2`, vars)],
  };
}
