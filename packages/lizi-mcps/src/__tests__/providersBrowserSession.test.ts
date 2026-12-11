import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createLiziMcpProviders } from '../providers.js';
import { runWithLiziMcpSessionContext } from '../session-context.js';
import type { LiziMcpSessionContext } from '../types.js';

type CapturedDeps = { getRuntime(): { call(req: unknown): unknown }; recipeFiles?: () => Promise<unknown> };
const capturedDeps: CapturedDeps[] = [];
vi.mock('../browser/index.js', () => ({
  createBrowserHostTools: (deps: CapturedDeps) => {
    capturedDeps.push(deps);
    return { __fake: 'host-tools' };
  },
  createBrowserMcpServer: (deps: CapturedDeps) => {
    capturedDeps.push(deps);
    return { __fake: 'mcp-server' };
  },
}));

beforeEach(() => {
  capturedDeps.length = 0;
  vi.clearAllMocks();
});

function buildWrappedRuntime(factoryCtx: {
  agentKind: string;
  workingDir: string;
  sessionId?: string;
}) {
  const innerCall = vi.fn(async (req: unknown) => ({ ok: true, req }));
  const provider = createLiziMcpProviders({
    browser: { getRuntime: () => ({ call: innerCall }) as never },
  }).find((p) => p.name === 'cindy_browser');
  expect(provider).toBeDefined();
  provider!.toClaudeSdkConfig(factoryCtx);
  expect(capturedDeps).toHaveLength(1);
  return { runtime: capturedDeps[0]!.getRuntime(), innerCall };
}

describe('cindy_browser provider — __mcpSessionId 注入', () => {
  it.each([
    ['plugin', 'rsb-webview'], ['plugin', 'external'], ['plugin', 'user-browser'],
    ['agent', 'rsb-webview'],
  ] as const)('%s under %s does not acquire an unrelated task identity', async (caller, backend) => {
    const innerCall = vi.fn(async (request: unknown) => ({ ok: true, request }));
    const provider = createLiziMcpProviders({ browser: {
      getRuntime: () => ({ call: innerCall }) as never, getBackendKind: () => backend,
    } }).find(item => item.name === 'cindy_browser')!;
    const context: LiziMcpSessionContext = { agentKind: 'claude-code', workingDir: '',
      ...(caller === 'plugin' ? { hostCaller: { kind: 'plugin', pluginId: 'browser-test', dataOwnerId: 'owner', ownerGeneration: 1 } } : {}) };
    context.getSessionContext = () => context;
    if (caller === 'plugin') provider.toHostTools!(context); else provider.toClaudeSdkConfig(context);
    const result = await runWithLiziMcpSessionContext({ agentKind: 'codex', workingDir: '', sessionId: 'unrelated-task' },
      () => capturedDeps[0]!.getRuntime().call({ action: 'status' }));
    if (caller === 'plugin' && backend === 'rsb-webview') {
      expect(result).toMatchObject({ ok: false, errorCode: 'BROWSER_RUNTIME_ACTION_FAILED' });
      expect(innerCall).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ ok: true });
      expect(innerCall).toHaveBeenCalledExactlyOnceWith({ action: 'status' });
    }
  });

  it('binds adapter file access to each calling task instead of UI focus', async () => {
    const recipeFiles = vi.fn(async (_sessionId?: string) => ({
      read: () => Buffer.from('fake-image'), open: () => 1,
    }));
    const provider = createLiziMcpProviders({ browser: {
      getRuntime: () => ({ call: vi.fn() }) as never, recipeFiles,
    } }).find(p => p.name === 'cindy_browser')!;
    provider.toClaudeSdkConfig({ agentKind: 'codex', workingDir: '' });
    for (const sessionId of ['first-task', 'second-task']) {
      await runWithLiziMcpSessionContext({ agentKind: 'codex', workingDir: '', sessionId },
        () => capturedDeps[0]!.recipeFiles!());
    }
    expect(recipeFiles.mock.calls).toEqual([['first-task'], ['second-task']]);
  });

  it('Claude 路径:factory ctx 自带 sessionId,直接注入', async () => {
    const { runtime, innerCall } = buildWrappedRuntime({
      agentKind: 'claude-code',
      workingDir: '/w',
      sessionId: 'claude-session',
    });
    await runtime.call({ action: 'status' });
    expect(innerCall).toHaveBeenCalledWith({
      action: 'status',
      __mcpSessionId: 'claude-session',
    });
  });

  it('Codex 路径:factory ctx 为空,tool-call 时从 AsyncLocalStorage 取', async () => {
    const { runtime, innerCall } = buildWrappedRuntime({
      agentKind: 'codex',
      workingDir: '',
    });
    await runWithLiziMcpSessionContext(
      { agentKind: 'codex', workingDir: '/w', sessionId: 'codex-thread-session' },
      () => runtime.call({ action: 'open', url: 'https://x.test' }),
    );
    expect(innerCall).toHaveBeenCalledWith({
      action: 'open',
      url: 'https://x.test',
      __mcpSessionId: 'codex-thread-session',
    });
  });

  it('两条路径都无 sessionId 时原样透传(host 端 fallback 生效)', async () => {
    const { runtime, innerCall } = buildWrappedRuntime({
      agentKind: 'codex',
      workingDir: '',
    });
    await runtime.call({ action: 'status' });
    expect(innerCall).toHaveBeenCalledWith({ action: 'status' });
  });
});
