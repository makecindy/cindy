import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { assessModelSwitchContext, MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
  shouldBlockLegacyRemotePiModelWindowSwitch } from '../../shared/modelSwitchAssessment';
import { resolveProviderModelContextWindow } from '../lib/providerModels';

const source = ts.createSourceFile('ChatInput.tsx', readFileSync(resolve(__dirname,
  '../components/new-chat/ChatInput.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const callbacks = new Map<string, string>();
function visit(node: ts.Node) {
  if (ts.isVariableDeclaration(node) && node.initializer && ts.isCallExpression(node.initializer) &&
      node.name.getText(source) === 'confirmModelSwitchContextGuard') {
    callbacks.set('guard', node.initializer.arguments[0].getText(source));
  }
  ts.forEachChild(node, visit);
}
visit(source);

const unverifiedPlaceholder = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 500_000,
  contextWindowVerified: false, efforts: [], defaultEffort: null,
};
const explicit500k = {
  id: 'custom-model', name: 'Custom Model', contextWindow: 500_000,
  contextWindowVerified: true, contextWindowExplicit: true, efforts: [], defaultEffort: null,
};
const verifiedSmall = {
  id: 'small-model', name: 'Small Model', contextWindow: 200_000,
  contextWindowVerified: true, efforts: [], defaultEffort: null,
};
const provider = (models: unknown[]) => ({
  id: 'custom-source', name: 'Custom Source', connected: true, agents: ['claude-code'],
  routing: { 'claude-code': {} }, models: { 'claude-code': models },
});

function setup(options: {
  providers: unknown[];
  used?: number;
  current?: number;
  runtimeAgentKind?: string;
  currentModelAgentKind?: string;
  remoteHostId?: string | null;
} = { providers: [provider([unverifiedPlaceholder])] }) {
  const toast = { error: vi.fn(), warning: vi.fn(), success: vi.fn() };
  const context = { contextTokens: options.used ?? 600_000, contextWindow: options.current ?? 1_000_000, isRunning: false };
  const bindings = {
    sessionId: 's1',
    remoteHostId: options.remoteHostId ?? null,
    runtimeAgentKind: options.runtimeAgentKind ?? 'claude-code',
    currentModelAgentKind: options.currentModelAgentKind ?? 'claude-code',
    deviceLinkDeviceId: undefined,
    hostSupportsRemoteModelWindowRebuild: false,
    providers: options.providers,
    piCaps: { capabilities: {} },
    makerChatStore: { getSnapshot: () => ({ agentStatus: context }) },
    getSessionDeviceId: () => undefined,
    effectiveSourceIdForModel: (_providers: unknown, id: string) => id,
    resolveProviderModelContextWindow,
    getModelById: () => undefined,
    assessModelSwitchContext,
    MODEL_WINDOW_SWITCH_FORCE_REBUILD_PCT,
    shouldBlockLegacyRemotePiModelWindowSwitch,
    t: (key: string) => key,
    toast,
  };
  const compiled = ts.transpileModule(`const guard = ${callbacks.get('guard')}; return guard;`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const guard = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as (
    modelId: string,
    sourceRemoteDeviceId?: string,
    targetProviderId?: string | null,
    verifiedTargetContextWindow?: number,
    verifiedContextTokens?: number,
    requireDestructiveConfirmation?: boolean,
    stagingSameAgentSelection?: boolean,
  ) => Promise<boolean | number>;
  return { guard, toast };
}

async function withBounds<T>(
  bounds: Record<string, unknown> | null,
  run: (getBounds: ReturnType<typeof vi.fn>) => Promise<T>,
): Promise<T> {
  const getBounds = vi.fn(async () => bounds);
  const original = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = {
    electronAPI: { maker: { getSessionContextWindowBounds: getBounds } },
  };
  try {
    return await run(getBounds);
  } finally {
    if (original === undefined) delete (globalThis as { window?: unknown }).window;
    else (globalThis as { window?: unknown }).window = original;
  }
}

afterEach(() => {
  const global = globalThis as { window?: unknown };
  if (global.window === undefined) delete global.window;
});

describe('local non-Pi model switch confirmation window', () => {
  it('does not pre-confirm the unverified 500K placeholder on a manual local switch', async () => {
    const h = setup({ providers: [provider([unverifiedPlaceholder])], used: 600_000 });
    await expect(h.guard('custom-model', undefined, 'custom-source')).resolves.toBe(true);
  });

  it('lets the main process decide when the effective target window cannot be determined yet', async () => {
    const h = setup({ providers: [provider([unverifiedPlaceholder])], used: 600_000 });
    await expect(
      h.guard('custom-model', undefined, 'custom-source', undefined, undefined, false, true),
    ).resolves.toBe(true);
  });

  it('uses the session budget window for a same-engine staged local switch', async () => {
    const h = setup({ providers: [provider([unverifiedPlaceholder])], used: 600_000 });
    const bounds = {
      providerId: 'custom-source', defaultWindow: 500_000, maxWindow: null, modelLimit: null,
      budget: 1_000_000, budgetCustomized: true, defaultEffectiveWindow: null,
      maxEffectiveWindow: null, effectiveWindowsReported: true,
    };
    await withBounds(bounds, async (getBounds) => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source', undefined, undefined, false, true),
      ).resolves.toBe(1_000_000);
      expect(getBounds).toHaveBeenCalledWith('s1', {
        agent: 'claude-code', providerId: 'custom-source', model: 'custom-model',
      });
    });
  });

  it('keeps an explicit verified 500K window', async () => {
    const h = setup({ providers: [provider([explicit500k])], used: 600_000 });
    const bounds = {
      providerId: 'custom-source', defaultWindow: 500_000, maxWindow: 500_000, modelLimit: null,
      budget: 1_000_000, budgetCustomized: true, defaultEffectiveWindow: 500_000,
      maxEffectiveWindow: 500_000, effectiveWindowsReported: true,
    };
    await withBounds(bounds, async () => {
      await expect(
        h.guard('custom-model', undefined, 'custom-source'),
      ).resolves.toBe(500_000);
    });
  });

  it('still confirms a smaller verified window', async () => {
    const h = setup({ providers: [provider([verifiedSmall])], used: 240_000 });
    await expect(
      h.guard('small-model', undefined, 'custom-source', undefined, undefined, false, true),
    ).resolves.toBe(200_000);
    expect(h.toast.warning).toHaveBeenCalledWith(
      'newChat.chatInput.modelSwitchContextGuard.condensedToast', { duration: 4000 },
    );
  });

  it('keeps protecting remote tasks whose target window is unknown', async () => {
    const h = setup({
      providers: [],
      used: 240_000,
      remoteHostId: 'ssh-host',
    });
    await expect(
      h.guard('custom-model', undefined, 'custom-source'),
    ).resolves.toBe(false);
  });
});
