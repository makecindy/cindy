// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModelGroupResolveResult, ModelGroupRoute } from '../../../../shared/modelGroups';
import { pluginEngineHostRoutedProviderId } from '../../../../shared/pluginEngines';
import { withEngineWhenAmbiguous } from '@/features/model-groups/relationGraph';
import { ModelGroupRoutePreview } from '../ModelGroupRoutePreview';

const DSH_KEY = '_root__dsh-acp:dsh';
const OPENCODE_ID = 'custom:opencode-go';
const COMMAND_ID = 'custom:command-code';
const DSH_OPENCODE = pluginEngineHostRoutedProviderId(DSH_KEY, OPENCODE_ID);
const DSH_COMMAND = pluginEngineHostRoutedProviderId(DSH_KEY, COMMAND_ID);

const h = vi.hoisted(() => ({
  resolve: vi.fn<() => Promise<ModelGroupResolveResult>>(),
}));

const i18nValue = {
  t: (key: string, values?: Record<string, unknown>) =>
    values?.left !== undefined ? `${key}:${String(values.left)}` : key,
  i18n: { resolvedLanguage: 'zh-CN', language: 'zh-CN' },
};

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => i18nValue,
}));
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('../providersPageApi', () => ({
  useProvidersPageApi: () => ({
    modelGroups: {
      resolve: () => h.resolve(),
    },
  }),
}));
vi.mock('@/features/model-groups/modelGroupsClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/features/model-groups/modelGroupsClient')>();
  return {
    ...actual,
    useModelGroupCandidateNames: () => (candidate: { providerId: string; model: string }) => {
      if (candidate.providerId === DSH_OPENCODE) {
        return {
          provider: undefined,
          harnessName: 'DeepSeek Harness',
          modelName: 'DeepSeek V4.1 Flash',
          sourceName: 'OpenCode Go',
          sourceLabel: 'OpenCode Go',
          known: true,
          connected: true,
        };
      }
      if (candidate.providerId === DSH_COMMAND) {
        return {
          provider: undefined,
          harnessName: 'DeepSeek Harness',
          modelName: 'DeepSeek V4.1 Flash',
          sourceName: 'Command Code',
          sourceLabel: 'Command Code',
          known: true,
          connected: true,
        };
      }
      return {
        provider: undefined,
        modelName: 'DeepSeek V4.1 Flash',
        sourceName: candidate.providerId === COMMAND_ID ? 'Command Code' : 'OpenCode Go',
        sourceLabel: candidate.providerId === COMMAND_ID ? 'Command Code' : 'OpenCode Go',
        known: true,
        connected: true,
      };
    },
  };
});

describe('ModelGroupRoutePreview host-routed ACP display', () => {
  const NOW = Date.UTC(2026, 11, 23, 12, 0, 0);
  const DAY_MS = 86_400_000;
  const route: ModelGroupRoute = {
    id: 'ds-route',
    name: 'DeepSeek V4.1',
    strategy: 'expiring',
    candidates: [
      { agentKind: 'cc', providerId: COMMAND_ID, model: 'deepseek-v4.1-flash' },
      { agentKind: 'acp', providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash' },
      { agentKind: 'acp', providerId: DSH_COMMAND, model: 'deepseek-v4.1-flash' },
    ],
  };

  beforeEach(() => {
    h.resolve.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('shows harness name, remaining quota for other host providers, and suppresses duplicate quota on same host provider', async () => {
    h.resolve.mockResolvedValue({
      outcome: 'routed',
      groupName: 'DeepSeek V4.1',
      route: { agentKind: 'cc', providerId: COMMAND_ID, model: 'deepseek-v4.1-flash' },
      modelName: 'DeepSeek V4.1 Flash',
      sourceName: 'Command Code',
      why: 'expiring',
      quota: { usedPercent: 25, resetAtMs: NOW + 2 * DAY_MS, windowMs: 7 * DAY_MS },
      trace: [
        {
          agentKind: 'cc',
          providerId: COMMAND_ID,
          model: 'deepseek-v4.1-flash',
          modelName: 'DeepSeek V4.1 Flash',
          sourceName: 'Command Code',
          state: 'picked',
          why: 'expiring',
          quota: { usedPercent: 25, resetAtMs: NOW + 2 * DAY_MS, windowMs: 7 * DAY_MS },
        },
        {
          agentKind: 'acp',
          providerId: DSH_OPENCODE,
          model: 'deepseek-v4.1-flash',
          modelName: 'DeepSeek V4.1 Flash',
          sourceName: 'OpenCode Go',
          state: 'standby',
          why: 'standby',
          quota: { usedPercent: 29, resetAtMs: NOW + 5 * DAY_MS, windowMs: 7 * DAY_MS },
        },
        {
          agentKind: 'acp',
          providerId: DSH_COMMAND,
          model: 'deepseek-v4.1-flash',
          modelName: 'DeepSeek V4.1 Flash',
          sourceName: 'Command Code',
          state: 'standby',
          why: 'standby',
          quota: { usedPercent: 25, resetAtMs: NOW + 2 * DAY_MS, windowMs: 7 * DAY_MS },
        },
      ],
    });

    render(<ModelGroupRoutePreview routes={[route]} nameCandidates={route.candidates} resetKey="k1" />);
    fireEvent.click(screen.getByRole('button', { name: 'modelGroups.settings.try.run' }));

    await waitFor(() => {
      expect(screen.getByText('DeepSeek V4.1 Flash · OpenCode Go · DeepSeek Harness')).toBeTruthy();
    });
    expect(screen.getByText('DeepSeek V4.1 Flash · Command Code · DeepSeek Harness')).toBeTruthy();
    expect(screen.getByText('modelGroups.why.standbyQuota:71')).toBeTruthy();
    expect(screen.getByText('modelGroups.why.standby')).toBeTruthy();
  });

  it('disambiguates colliding host-routed ACP nodes with harnessName instead of raw providerId', () => {
    const disambiguated = withEngineWhenAmbiguous(
      [
        {
          id: 'n1',
          kind: 'source',
          name: 'DeepSeek V4.1 Flash · OpenCode Go',
          candidate: { agentKind: 'cc', providerId: OPENCODE_ID, model: 'deepseek-v4.1-flash' },
        },
        {
          id: 'n2',
          kind: 'source',
          name: 'DeepSeek V4.1 Flash · OpenCode Go',
          candidate: { agentKind: 'acp', providerId: DSH_OPENCODE, model: 'deepseek-v4.1-flash' },
        },
      ],
      (candidate) => (candidate.providerId === DSH_OPENCODE ? 'DeepSeek Harness' : undefined),
    );
    expect(disambiguated[0]?.name).toBe('DeepSeek V4.1 Flash · OpenCode Go · Claude');
    expect(disambiguated[1]?.name).toBe('DeepSeek V4.1 Flash · OpenCode Go · DeepSeek Harness');
  });
});
