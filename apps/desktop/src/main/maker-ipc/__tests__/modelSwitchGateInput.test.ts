import { describe, expect, it } from 'vitest';
import type { Catalog, Provider } from '@cindy/model-providers';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../../shared/llamaCpp';
import { resolveConfiguredContextWindowValue } from '../../../shared/sessionContextWindow';
import {
  describeModelWindowGateFailure,
  resolveFinalPiSwitchWindow,
  resolveModelSwitchContextTokens,
  resolveModelSwitchWindows,
  resolvePiSwitchContextTokens,
} from '../modelSwitchGateInput';

describe('model switch gate input', () => {
  const windows: Record<string, number> = { 'big/model': 200_000, 'small/model': 32_000 };
  const resolveRouteWindow = (_kind: string, modelId: string, pid: string | null) =>
    pid === 'provider' ? windows[modelId] ?? null : null;
  const base = {
    resolveRouteWindow, model: 'small/model', targetRouteProviderId: 'provider',
    currentRuntimeModel: 'big/model', currentProviderId: 'provider', piPreview: undefined, liveCurrentWindow: undefined,
  };

  it('verifies both windows from the catalog for Claude and Codex, ignoring a live window', () => {
    expect(resolveModelSwitchWindows({ ...base, runtimeAgentKind: 'claude-code', liveCurrentWindow: 1_000_000 }))
      .toEqual({ verifiedTargetWindow: 32_000, verifiedCurrentWindow: 200_000 });
  });

  it('takes Pi\'s current window only from its runtime and caps a verified preview by the catalog', () => {
    expect(resolveModelSwitchWindows({ ...base, runtimeAgentKind: 'pi', liveCurrentWindow: 128_000,
      piPreview: { windowVerified: true, targetContextWindow: 64_000 } }))
      .toEqual({ verifiedTargetWindow: 32_000, verifiedCurrentWindow: 128_000 });
    expect(resolveModelSwitchWindows({ ...base, runtimeAgentKind: 'pi', targetRouteProviderId: 'other',
      piPreview: { windowVerified: true, targetContextWindow: 64_000 } }))
      .toEqual({ verifiedTargetWindow: 64_000, verifiedCurrentWindow: undefined });
  });

  it('keeps a custom user provider modelLimit override in Pi model switch windows while tightening by session budget and capping non-custom providers', () => {
    const modelId = 'Qwen3.8-FN-NVFP4-DQ6_K';
    const row = {
      id: modelId,
      name: modelId,
      contextWindow: 262_144,
      contextWindowVerified: true,
      efforts: [],
      defaultEffort: null,
    };
    const makeProvider = (overrides: Partial<Provider>): Provider => ({
      id: overrides.id ?? 'basalt',
      name: overrides.id ?? 'basalt',
      source: 'user',
      agents: ['pi'],
      auth: { method: 'apiKey' },
      routing: { pi: { upstream: 'http://127.0.0.1:8080/v1', authStrategy: 'api-key-header' } },
      models: { pi: [row] },
      ...overrides,
    });
    const catalog: Pick<Catalog, 'providers'> = {
      providers: [
        makeProvider({ id: 'basalt', source: 'user' }),
        makeProvider({ id: 'xd', source: 'builtin' }),
        makeProvider({ id: 'org-gateway', source: 'organization' }),
        makeProvider({ id: MANAGED_LLAMACPP_PROVIDER_ID, source: 'user', auth: { method: 'none' } }),
        makeProvider({ id: 'codex-extra', source: 'user', auth: { method: 'oauth', native: 'codex' } }),
      ],
    };
    const resolveFor = (sessionBudget: number | null) =>
      (_agentKind: string, id: string, pid: string | null) =>
        resolveConfiguredContextWindowValue({
          catalog,
          agent: 'pi',
          sourceProviderId: pid,
          modelId: id,
          sessionBudget,
          modelLimit: 524_288,
        });

    expect(
      resolveModelSwitchWindows({
        runtimeAgentKind: 'pi',
        resolveRouteWindow: resolveFor(null),
        model: modelId,
        targetRouteProviderId: 'basalt',
        currentRuntimeModel: modelId,
        currentProviderId: 'basalt',
        piPreview: { windowVerified: true, targetContextWindow: 524_288 },
        liveCurrentWindow: 524_288,
      }),
    ).toEqual({ verifiedTargetWindow: 524_288, verifiedCurrentWindow: 524_288 });

    expect(
      resolveModelSwitchWindows({
        runtimeAgentKind: 'pi',
        resolveRouteWindow: resolveFor(300_000),
        model: modelId,
        targetRouteProviderId: 'basalt',
        currentRuntimeModel: modelId,
        currentProviderId: 'basalt',
        piPreview: { windowVerified: true, targetContextWindow: 524_288 },
        liveCurrentWindow: 524_288,
      }),
    ).toEqual({ verifiedTargetWindow: 300_000, verifiedCurrentWindow: 524_288 });

    for (const pid of ['xd', 'org-gateway', MANAGED_LLAMACPP_PROVIDER_ID, 'codex-extra']) {
      expect(
        resolveModelSwitchWindows({
          runtimeAgentKind: 'pi',
          resolveRouteWindow: resolveFor(null),
          model: modelId,
          targetRouteProviderId: pid,
          currentRuntimeModel: modelId,
          currentProviderId: pid,
          piPreview: { windowVerified: true, targetContextWindow: 524_288 },
          liveCurrentWindow: 262_144,
        }),
      ).toEqual({ verifiedTargetWindow: 262_144, verifiedCurrentWindow: 262_144 });
    }
  });

  it('uses the final native Pi window when owner-local metadata is missing, including a smaller window', () => {
    expect(resolveFinalPiSwitchWindow(32_000, null, false)).toBe(32_000);
    expect(resolveFinalPiSwitchWindow(128_000, 32_000, false)).toBe(32_000);
    expect(resolveFinalPiSwitchWindow(32_000, 128_000, false)).toBe(32_000);
    expect(resolveFinalPiSwitchWindow(32_000, null, true)).toBeUndefined();
  });

  it.each([undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])('rejects an invalid final native Pi window: %s', reported => {
    expect(resolveFinalPiSwitchWindow(reported, null, false)).toBeUndefined();
    expect(resolveFinalPiSwitchWindow(reported, 128_000, false)).toBeUndefined();
  });

  it('resolves the current window on the task\'s own source provider', () => {
    expect(resolveModelSwitchWindows({ ...base, runtimeAgentKind: 'codex' }).verifiedCurrentWindow).toBe(200_000);
    expect(resolveModelSwitchWindows({ ...base, runtimeAgentKind: 'codex', currentProviderId: 'other' }).verifiedCurrentWindow)
      .toBeUndefined();
  });

  it('uses one token per serialized byte only for a complete snapshot with zero native usage', () => {
    const textEstimate = {
      method: 'text-heuristic' as const, coversAllMessageContent: true, serializedMessageBytes: 420_100,
      items: [{ source: 'native', tokens: 1 }, { source: 'messages', tokens: 105_000 }],
    };
    expect(resolvePiSwitchContextTokens({ totalTokens: 0, textEstimate })).toBe(420_100);
    expect(resolvePiSwitchContextTokens({ totalTokens: 300, textEstimate })).toBe(300);
    expect(resolvePiSwitchContextTokens({ totalTokens: Number.NaN, textEstimate })).toBe(0);
    expect(resolvePiSwitchContextTokens({ totalTokens: 0, textEstimate: { ...textEstimate, items: [] } })).toBe(0);
    for (const serializedMessageBytes of [undefined, 0, -1, 105_000, 420_100.5, Infinity, Number.NaN]) {
      expect(resolvePiSwitchContextTokens({ totalTokens: 0, textEstimate: { ...textEstimate, serializedMessageBytes } })).toBe(0);
    }
  });

  it('does not take a persisted reading that is not a valid count', () => {
    for (const contextTokens of [Number.NaN, -1, Number.POSITIVE_INFINITY]) {
      expect(resolveModelSwitchContextTokens({ contextTokens }, undefined)).toEqual({ contextTokensKnown: false, contextTokens: 0 });
    }
    expect(resolveModelSwitchContextTokens({ contextTokens: -1 }, Number.NaN)).toEqual({ contextTokensKnown: false, contextTokens: 0 });
  });

  it('counts live usage only when authoritative, otherwise the persisted reading', () => {
    expect(resolveModelSwitchContextTokens({ contextTokens: 10 }, 90_000)).toEqual({ contextTokensKnown: true, contextTokens: 90_000 });
    expect(resolveModelSwitchContextTokens({ contextTokens: 120_000 }, 0)).toEqual({ contextTokensKnown: true, contextTokens: 120_000 });
    expect(resolveModelSwitchContextTokens({ contextTokens: 0 }, 0)).toEqual({ contextTokensKnown: true, contextTokens: 0 });
    expect(resolveModelSwitchContextTokens({ contextTokens: null }, undefined)).toEqual({ contextTokensKnown: false, contextTokens: 0 });
  });

  describe('model window gate refusal', () => {
    it.each([
      { verifiedCurrentWindow: undefined },
      { targetContextWindow: undefined },
      { contextTokensKnown: false },
    ])('allows Claude to try the selected route with incomplete metadata: %j', missing => {
      expect(describeModelWindowGateFailure({
        contextTokensKnown: true, verifiedCurrentWindow: 200_000, targetContextWindow: 128_000,
        runtimeAgentKind: 'claude-code', model: 'next', targetRouteProviderId: 'provider',
        rebuildLiveOrcaWorker: false, piPreview: undefined, ...missing,
      })).toBeNull();
    });
    const base = {
      contextTokensKnown: true, verifiedCurrentWindow: 250_000, targetContextWindow: 1_000_000,
      runtimeAgentKind: 'pi', model: 'deepseek-v4.1-flash', targetRouteProviderId: 'opencode-go',
      rebuildLiveOrcaWorker: false, piPreview: { action: 'refresh' },
    };

    it('passes a hot switch or a refresh with every window verified', () => {
      expect(describeModelWindowGateFailure({ ...base, piPreview: { action: 'hot' } })).toBeNull();
      expect(describeModelWindowGateFailure(base)).toBeNull();
      expect(describeModelWindowGateFailure({ ...base, runtimeAgentKind: 'claude-code', piPreview: undefined })).toBeNull();
    });

    it.each(['hot', 'refresh'])('allows an owner-local Pi %s to read the target window from the final runtime', action => {
      const unknownTarget = {
        ...base, model: 'chatgpt/gpt-6.2-sol', targetRouteProviderId: 'openai',
        targetContextWindow: undefined, piPreview: { action },
      };
      expect(describeModelWindowGateFailure({ ...unknownTarget, allowRuntimeTargetWindow: true })).toBeNull();
      expect(describeModelWindowGateFailure(unknownTarget)?.category).toBe('target-window-unverified');
      expect(describeModelWindowGateFailure({ ...unknownTarget, allowRuntimeTargetWindow: true,
        contextTokensKnown: false })?.category).toBe('context-usage-unknown');
      expect(describeModelWindowGateFailure({ ...unknownTarget, allowRuntimeTargetWindow: true,
        verifiedCurrentWindow: undefined })?.category).toBe('current-window-unverified');
    });

    it.each(['rebuild', 'unavailable', undefined])('does not bypass missing target metadata for Pi preview %s', action => {
      expect(describeModelWindowGateFailure({ ...base, targetContextWindow: undefined,
        allowRuntimeTargetWindow: true, piPreview: { action } })?.category).toBe('target-window-unverified');
    });

    it('does not bypass unknown target metadata for an Orca worker rebuild', () => {
      expect(describeModelWindowGateFailure({ ...base, targetContextWindow: undefined,
        allowRuntimeTargetWindow: true, rebuildLiveOrcaWorker: true })?.category).toBe('target-window-unverified');
    });

    it('names an unverified target model by route, in the gate\'s check order', () => {
      expect(describeModelWindowGateFailure({ ...base, targetContextWindow: undefined, piPreview: undefined }))
        .toEqual({ category: 'target-window-unverified', detail: 'target model opencode-go/deepseek-v4.1-flash has no verified context window' });
      expect(describeModelWindowGateFailure({ ...base, targetRouteProviderId: null, targetContextWindow: undefined })?.detail)
        .toBe('target model deepseek-v4.1-flash has no verified context window');
      expect(describeModelWindowGateFailure({ ...base, contextTokensKnown: false, verifiedCurrentWindow: undefined })?.category)
        .toBe('context-usage-unknown');
      expect(describeModelWindowGateFailure({ ...base, verifiedCurrentWindow: undefined })?.category)
        .toBe('current-window-unverified');
    });

    it('carries Pi\'s preview reason and tells a missing preview apart', () => {
      expect(describeModelWindowGateFailure({ ...base, piPreview: { action: 'rebuild' } }))
        .toEqual({ category: 'pi-preview-rebuild', detail: 'Pi cannot switch to opencode-go/deepseek-v4.1-flash' });
      expect(describeModelWindowGateFailure({ ...base, piPreview: { action: 'unavailable', reason: 'Pi provider \'x\' is not available in the current catalog' } }))
        .toEqual({ category: 'pi-preview-unavailable', detail: 'Pi provider \'x\' is not available in the current catalog' });
      expect(describeModelWindowGateFailure({ ...base, piPreview: undefined })?.category).toBe('pi-preview-missing');
      expect(describeModelWindowGateFailure({ ...base, rebuildLiveOrcaWorker: true })?.category).toBe('orca-worker-rebuild');
    });

    it('allows switching away from a confirmed missing cold Pi connection only when usage and target window are verified', () => {
      const missingOld = {
        ...base,
        verifiedCurrentWindow: undefined,
        piPreview: undefined,
        missingCurrentColdPiConnection: true,
      };
      expect(describeModelWindowGateFailure(missingOld)).toBeNull();
      expect(
        describeModelWindowGateFailure({
          ...missingOld,
          targetContextWindow: undefined,
          allowRuntimeTargetWindow: true,
          piPreview: { action: 'hot' },
        }),
      ).toEqual({
        category: 'target-window-unverified',
        detail: 'target model opencode-go/deepseek-v4.1-flash has no verified context window',
      });
      expect(
        describeModelWindowGateFailure({ ...missingOld, contextTokensKnown: false })?.category,
      ).toBe('context-usage-unknown');
      expect(
        describeModelWindowGateFailure({ ...missingOld, rebuildLiveOrcaWorker: true })?.category,
      ).toBe('orca-worker-rebuild');
    });
  });
});
