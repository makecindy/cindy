// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import {
  GOOGLE_AI_STUDIO_CLAIM_CREDITS_URL,
  GOOGLE_CLOUD_BILLING_URL,
  GoogleGeminiDetailPlanRow,
  isGoogleGeminiApiProvider,
} from '../GoogleAiPlanBanner';

function makeProvider(overrides: Partial<ProviderView> = {}): ProviderView {
  return {
    id: 'google-gemini-api',
    name: 'Google Gemini API',
    source: 'user',
    connected: true,
    agents: ['pi'],
    models: { pi: [] },
    routing: {},
    auth: { method: 'apiKey' },
    ...overrides,
  } as ProviderView;
}

describe('GoogleGeminiDetailPlanRow', () => {
  afterEach(() => cleanup());

  it('opens claim credits guide, Google Cloud Billing, and Antigravity connect action', () => {
    const onOpenExternal = vi.fn();
    const onOpenAntigravity = vi.fn();

    render(
      <GoogleGeminiDetailPlanRow
        antigravityInstalled={false}
        onOpenExternal={onOpenExternal}
        onOpenAntigravity={onOpenAntigravity}
      />,
    );

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.providers.wizard.googleGeminiSubscription.claimCreditsAction',
      }),
    );
    expect(onOpenExternal).toHaveBeenCalledWith(GOOGLE_AI_STUDIO_CLAIM_CREDITS_URL);

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.providers.detail.googleAiPlan.viewBilling',
      }),
    );
    expect(onOpenExternal).toHaveBeenCalledWith(GOOGLE_CLOUD_BILLING_URL);
    expect(GOOGLE_CLOUD_BILLING_URL).toBe('https://console.cloud.google.com/billing');

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.providers.detail.googleAiPlan.connectAntigravity',
      }),
    );
    expect(onOpenAntigravity).toHaveBeenCalledTimes(1);
  });

  it('shows openAntigravity when installed and hides button when callback is omitted', () => {
    const onOpenExternal = vi.fn();
    const onOpenAntigravity = vi.fn();

    const { rerender } = render(
      <GoogleGeminiDetailPlanRow
        antigravityInstalled
        onOpenExternal={onOpenExternal}
        onOpenAntigravity={onOpenAntigravity}
      />,
    );

    expect(
      screen.getByRole('button', {
        name: 'settings.providers.detail.googleAiPlan.openAntigravity',
      }),
    ).toBeTruthy();

    rerender(
      <GoogleGeminiDetailPlanRow
        antigravityInstalled
        onOpenExternal={onOpenExternal}
      />,
    );

    expect(
      screen.queryByRole('button', {
        name: 'settings.providers.detail.googleAiPlan.openAntigravity',
      }),
    ).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: 'settings.providers.detail.googleAiPlan.connectAntigravity',
      }),
    ).toBeNull();
  });
});

describe('isGoogleGeminiApiProvider', () => {
  it('matches Google Gemini API key providers by id, preset, or official upstream host', () => {
    expect(isGoogleGeminiApiProvider(makeProvider({ id: 'google-gemini-api' }))).toBe(true);
    expect(isGoogleGeminiApiProvider(makeProvider({ id: 'gemini' }))).toBe(true);
    expect(
      isGoogleGeminiApiProvider(
        makeProvider({
          id: 'custom-gemini',
          routing: {
            pi: {
              catalogPresetId: 'google-gemini-api',
              upstream: 'https://proxy.example.com/v1beta',
              authStrategy: 'api-key-header',
            },
          },
        }),
      ),
    ).toBe(true);
    expect(
      isGoogleGeminiApiProvider(
        makeProvider({
          id: 'custom-host',
          routing: {
            pi: {
              upstream: 'https://generativelanguage.googleapis.com/v1beta',
              authStrategy: 'api-key-header',
            },
          },
        }),
      ),
    ).toBe(true);
  });

  it('rejects OAuth providers and non-Google hosts', () => {
    expect(
      isGoogleGeminiApiProvider(
        makeProvider({
          id: 'google-gemini-api',
          auth: { method: 'oauth' },
        }),
      ),
    ).toBe(false);
    expect(
      isGoogleGeminiApiProvider(
        makeProvider({
          id: 'custom-other',
          routing: {
            pi: {
              upstream: 'https://api.openai.com/v1',
              authStrategy: 'api-key-header',
            },
          },
        }),
      ),
    ).toBe(false);
  });
});
