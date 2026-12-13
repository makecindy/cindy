import { ArrowRight, ExternalLink } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { ProviderView } from '@cindy/model-providers';
import { Button } from '@/components/ui/button';
import { GEMINI_API_PRESET_ID } from '../../../shared/geminiApiConnection';

export const GOOGLE_AI_STUDIO_CLAIM_CREDITS_URL =
  'https://aistudio.google.com/docs/google-ai-plans#claim-api-credits';
export const GOOGLE_AI_STUDIO_API_KEY_URL = 'https://aistudio.google.com/apikey';
export const GOOGLE_CLOUD_BILLING_URL = 'https://console.cloud.google.com/billing';

const GOOGLE_GENERATIVE_LANGUAGE_HOST = 'generativelanguage.googleapis.com';

const MONTHLY_CREDIT_TIERS = [
  { id: 'pro', amount: '$10' },
  { id: 'ultra5x', amount: '$40' },
  { id: 'ultra20x', amount: '$100' },
] as const;

function hasGoogleGeminiEndpoint(url: string | undefined): boolean {
  if (!url) return false;
  try {
    return new URL(url).hostname === GOOGLE_GENERATIVE_LANGUAGE_HOST;
  } catch {
    return false;
  }
}

export function isGoogleGeminiApiProvider(provider: ProviderView): boolean {
  if (provider.auth.method !== 'apiKey') return false;
  if (provider.id === GEMINI_API_PRESET_ID || provider.id === 'gemini') return true;
  for (const route of Object.values(provider.routing ?? {})) {
    if (!route) continue;
    if (route.catalogPresetId === GEMINI_API_PRESET_ID) return true;
    if (hasGoogleGeminiEndpoint(route.upstream)) return true;
  }
  return false;
}

export function openExternalUrl(
  url: string,
  customOpenExternal?: (targetUrl: string) => Promise<unknown> | unknown,
): void {
  if (customOpenExternal) {
    void customOpenExternal(url);
    return;
  }
  if (typeof window !== 'undefined' && typeof window.electronAPI?.openExternal === 'function') {
    void window.electronAPI.openExternal(url);
    return;
  }
  if (typeof window !== 'undefined') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function GoogleAiMonthlyCreditsPanel({
  onContinueApiKey,
  onOpenExternal,
}: {
  onContinueApiKey?: () => void;
  onOpenExternal?: (url: string) => Promise<unknown> | unknown;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="google-ai-monthly-credits-panel"
      className="flex flex-col gap-3 rounded-xl border p-3.5"
      style={{
        borderColor: 'var(--border-default)',
        backgroundColor: 'var(--surface-elevated)',
      }}
    >
      <div className="grid grid-cols-3 gap-2">
        {MONTHLY_CREDIT_TIERS.map((tier) => (
          <div
            key={tier.id}
            className="flex items-baseline justify-between gap-1 rounded-lg border px-2.5 py-1.5"
            style={{
              borderColor: 'var(--border-default)',
              backgroundColor: 'var(--surface)',
            }}
          >
            <span className="truncate text-11" style={{ color: 'var(--text-tertiary)' }}>
              {t(`settings.providers.wizard.googleGeminiSubscription.creditsTier.${tier.id}`)}
            </span>
            <span className="inline-flex shrink-0 items-baseline gap-0.5">
              <span
                className="text-13 font-medium tabular-nums"
                style={{ color: 'var(--settings-section-title)' }}
              >
                {tier.amount}
              </span>
              <span className="text-10" style={{ color: 'var(--text-tertiary)' }}>
                {t('settings.providers.wizard.googleGeminiSubscription.perMonth')}
              </span>
            </span>
          </div>
        ))}
      </div>

      <ol className="flex flex-col gap-2.5">
        <li className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full text-10 font-medium tabular-nums"
              style={{
                backgroundColor: 'var(--surface-chip)',
                color: 'var(--text-secondary)',
              }}
            >
              1
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-12 font-medium" style={{ color: 'var(--settings-section-title)' }}>
                {t('settings.providers.wizard.googleGeminiSubscription.creditsSteps.claimTitle')}
              </span>
              <span className="text-11 leading-snug" style={{ color: 'var(--text-tertiary)' }}>
                {t('settings.providers.wizard.googleGeminiSubscription.creditsSteps.claimDesc')}
              </span>
            </div>
          </div>
          <Button
            data-settings-search-action="Open Google AI Studio guide to claim monthly API credits"
            variant="secondary"
            size="xs"
            type="button"
            className="shrink-0"
            onClick={() => openExternalUrl(GOOGLE_AI_STUDIO_CLAIM_CREDITS_URL, onOpenExternal)}
          >
            {t('settings.providers.wizard.googleGeminiSubscription.claimCreditsAction')}
            <ExternalLink size={11} aria-hidden="true" />
          </Button>
        </li>

        <li
          className="flex items-center justify-between gap-3 border-t pt-2.5"
          style={{ borderColor: 'var(--border-default)' }}
        >
          <div className="flex min-w-0 items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full text-10 font-medium tabular-nums"
              style={{
                backgroundColor: 'var(--surface-chip)',
                color: 'var(--text-secondary)',
              }}
            >
              2
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-12 font-medium" style={{ color: 'var(--settings-section-title)' }}>
                {t('settings.providers.wizard.googleGeminiSubscription.creditsSteps.keyTitle')}
              </span>
              <span className="text-11 leading-snug" style={{ color: 'var(--text-tertiary)' }}>
                {t('settings.providers.wizard.googleGeminiSubscription.creditsSteps.keyDesc')}
              </span>
            </div>
          </div>
          <Button
            data-settings-search-action="Open Google AI Studio API keys page"
            variant="secondary"
            size="xs"
            type="button"
            className="shrink-0"
            onClick={() => openExternalUrl(GOOGLE_AI_STUDIO_API_KEY_URL, onOpenExternal)}
          >
            {t('settings.providers.wizard.setupLink.apiKey')}
            <ExternalLink size={11} aria-hidden="true" />
          </Button>
        </li>

        <li
          className="flex items-center justify-between gap-3 border-t pt-2.5"
          style={{ borderColor: 'var(--border-default)' }}
        >
          <div className="flex min-w-0 items-start gap-2">
            <span
              aria-hidden="true"
              className="mt-0.5 flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full text-10 font-medium tabular-nums"
              style={{
                backgroundColor: 'var(--surface-chip)',
                color: 'var(--text-secondary)',
              }}
            >
              3
            </span>
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-12 font-medium" style={{ color: 'var(--settings-section-title)' }}>
                {t('settings.providers.wizard.googleGeminiSubscription.creditsSteps.connectTitle')}
              </span>
              <span className="text-11 leading-snug" style={{ color: 'var(--text-tertiary)' }}>
                {t('settings.providers.wizard.googleGeminiSubscription.creditsSteps.connectDesc')}
              </span>
            </div>
          </div>
          {onContinueApiKey && (
            <Button
              data-settings-search-action="Continue to enter a paid Gemini API key with monthly credits"
              variant="cta"
              size="sm"
              type="button"
              className="shrink-0"
              onClick={onContinueApiKey}
            >
              {t('settings.providers.wizard.googleGeminiSubscription.continueApiKey')}
              <ArrowRight size={12} aria-hidden="true" />
            </Button>
          )}
        </li>
      </ol>
    </div>
  );
}

export function GoogleGeminiApiPlanHintCard({
  onSwitchToAntigravity,
  onOpenExternal,
}: {
  onSwitchToAntigravity?: () => void;
  onOpenExternal?: (url: string) => Promise<unknown> | unknown;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="google-gemini-api-plan-hint"
      className="flex flex-col gap-2.5 rounded-xl border p-3.5"
      style={{
        borderColor: 'var(--border-default)',
        backgroundColor: 'var(--surface-elevated)',
      }}
    >
      <span className="text-13 font-medium" style={{ color: 'var(--settings-section-title)' }}>
        {t('settings.providers.wizard.googleGeminiApi.planHintTitle')}
      </span>
      <p className="text-12 leading-relaxed" style={{ color: 'var(--text-secondary)' }}>
        {t('settings.providers.wizard.googleGeminiApi.planHintDesc')}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-settings-search-action="Open Google AI Studio guide to claim monthly API credits"
          variant="secondary"
          size="xs"
          type="button"
          onClick={() => openExternalUrl(GOOGLE_AI_STUDIO_CLAIM_CREDITS_URL, onOpenExternal)}
        >
          {t('settings.providers.wizard.googleGeminiSubscription.claimCreditsAction')}
          <ExternalLink size={11} aria-hidden="true" />
        </Button>
        <Button
          data-settings-search-action="Open Google AI Studio API keys page"
          variant="secondary"
          size="xs"
          type="button"
          onClick={() => openExternalUrl(GOOGLE_AI_STUDIO_API_KEY_URL, onOpenExternal)}
        >
          {t('settings.providers.wizard.setupLink.apiKey')}
          <ExternalLink size={11} aria-hidden="true" />
        </Button>
        {onSwitchToAntigravity && (
          <Button
            data-settings-search-action="Switch from Gemini API key to Antigravity subscription plugin"
            variant="secondary"
            tone="quiet"
            size="xs"
            type="button"
            onClick={onSwitchToAntigravity}
          >
            {t('settings.providers.wizard.googleGeminiApi.switchToAntigravity')}
          </Button>
        )}
      </div>
    </div>
  );
}

export function GoogleGeminiDetailPlanRow({
  antigravityInstalled,
  onOpenExternal,
  onOpenAntigravity,
}: {
  antigravityInstalled: boolean;
  onOpenExternal: (url: string) => Promise<unknown> | unknown;
  onOpenAntigravity?: () => void;
}) {
  const { t } = useTranslation();

  return (
    <div
      data-testid="google-gemini-detail-plan-row"
      className="flex shrink-0 flex-col gap-2.5 border-t px-5 py-3"
      style={{ borderColor: 'var(--settings-theme-card-border)' }}
    >
      <div className="flex flex-col gap-0.5">
        <span className="text-13 font-medium" style={{ color: 'var(--settings-section-title)' }}>
          {t('settings.providers.detail.googleAiPlan.title')}
        </span>
        <span className="text-12 leading-snug" style={{ color: 'var(--text-tertiary)' }}>
          {t('settings.providers.detail.googleAiPlan.description')}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          data-settings-search-action="Open Google AI Studio guide to claim monthly API credits"
          variant="secondary"
          size="xs"
          type="button"
          onClick={() => openExternalUrl(GOOGLE_AI_STUDIO_CLAIM_CREDITS_URL, onOpenExternal)}
        >
          {t('settings.providers.wizard.googleGeminiSubscription.claimCreditsAction')}
          <ExternalLink size={11} aria-hidden="true" />
        </Button>
        <Button
          data-settings-search-action="Open Google Cloud Billing to check remaining API credits and balance"
          variant="secondary"
          size="xs"
          type="button"
          onClick={() => openExternalUrl(GOOGLE_CLOUD_BILLING_URL, onOpenExternal)}
        >
          {t('settings.providers.detail.googleAiPlan.viewBilling')}
          <ExternalLink size={11} aria-hidden="true" />
        </Button>
        {onOpenAntigravity && (
          <Button
            data-settings-search-action="Open or connect the official Antigravity subscription plugin"
            variant="secondary"
            tone="quiet"
            size="xs"
            type="button"
            onClick={onOpenAntigravity}
          >
            {t(
              antigravityInstalled
                ? 'settings.providers.detail.googleAiPlan.openAntigravity'
                : 'settings.providers.detail.googleAiPlan.connectAntigravity',
            )}
          </Button>
        )}
      </div>
    </div>
  );
}
