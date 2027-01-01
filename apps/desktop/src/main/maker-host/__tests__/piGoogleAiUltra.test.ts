import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  root: '',
  owner: 'first',
  generation: 1,
  boundary: false,
  openExternal: vi.fn(async () => undefined),
  logWarn: vi.fn(),
  rpcRequests: [] as Array<Record<string, unknown>>,
  rpcModel: { provider: 'google-ai-ultra', id: 'gemini-4-neon' },
  rpcEnv: {} as Record<string, string | undefined>,
  terminal: null as null | {
    cwd: string;
    args: string[];
    options: Record<string, unknown>;
    kill: ReturnType<typeof vi.fn>;
    raw: Record<string, unknown>;
    push(chunk: string): void;
    end(exitCode: number): void;
  },
  nextTerminal: null as null | {
    windowsConpty?: boolean;
    isReady?: boolean;
    deferreds?: Array<{ run: () => void }>;
    onKill?: (signal?: string) => void;
    outSocketDestroy?: ReturnType<typeof vi.fn>;
    inSocketDestroy?: ReturnType<typeof vi.fn>;
    workerDispose?: ReturnType<typeof vi.fn>;
  },
}));

vi.mock('electron', () => ({ shell: { openExternal: fixture.openExternal } }));
vi.mock('../../appSessionState.js', () => ({
  getActiveAppSession: () => ({ dataOwnerId: fixture.owner, generation: fixture.generation }),
  isAppSessionBoundaryPending: () => fixture.boundary,
  onAppSessionInvalidated: () => () => undefined,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(fixture.root, fixture.owner, ...parts),
}));
vi.mock('../../agent-binaries/index.js', () => ({ getReadyBinaryPath: () => '/fixture/pi' }));
vi.mock('../../agent-binaries/binary-version-probe.js', () => ({
  probeBinaryVersion: async () => '1.9.0',
  isBinaryVersionNotOlder: () => true,
}));
vi.mock('../cli-proxy-bridge.js', () => ({ ensureCliProxyBridge: async () => 'http://127.0.0.1:8888' }));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ warn: fixture.logWarn }) },
}));
vi.mock('../outbound-proxy-resolver.js', () => ({ resolveDesktopOutboundProxy: vi.fn() }));
vi.mock('../../terminal/ptyFactory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../terminal/ptyFactory.js')>();
  return {
    ...actual,
    defaultPtySpawn: (_binary: string, args: string[], options: { cwd: string } & Record<string, unknown>) => {
      const config = fixture.nextTerminal;
      fixture.nextTerminal = null;
      let output: ((chunk: string) => void) | undefined;
      const exitListeners = new Set<(result: { exitCode: number }) => void>();
      const kill = vi.fn((signal?: string) => {
        config?.onKill?.(signal);
      });
      const raw: Record<string, unknown> = {
        onData: (handler: typeof output) => { output = handler; return { dispose: () => { output = undefined; } }; },
        onExit: (handler: (result: { exitCode: number }) => void) => {
          exitListeners.add(handler);
          return { dispose: () => { exitListeners.delete(handler); } };
        },
        kill,
      };
      if (config?.windowsConpty) {
        raw._isReady = config.isReady ?? true;
        raw._deferreds = config.deferreds ?? [];
        raw._agent = {
          _useConptyDll: Boolean(options.useConptyDll),
          inSocket: { destroy: config.inSocketDestroy ?? vi.fn(), destroyed: false },
          outSocket: { destroy: config.outSocketDestroy ?? vi.fn(), destroyed: false, listenerCount: () => 0, on: vi.fn(), once: vi.fn() },
          _conoutSocketWorker: { dispose: config.workerDispose ?? vi.fn() },
        };
      }
      fixture.terminal = {
        cwd: options.cwd, args, options, kill, raw,
        push: chunk => output?.(chunk),
        end: exitCode => {
          for (const listener of [...exitListeners]) listener({ exitCode });
        },
      };
      return raw;
    },
  };
});

vi.mock('../../../../../../packages/maker-core/src/agents/pi/transport.js', () => ({
  createPiStdioTransport: (opts: { env?: Record<string, string | undefined> }) => {
    fixture.rpcEnv = { ...(opts.env ?? {}) };
    return {
      writeLine: async () => undefined,
      onLine: () => () => undefined,
      onStderr: () => () => undefined,
      onClose: () => () => undefined,
      close: async () => undefined,
      pid: 1234,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => undefined,
}));
vi.mock('../../../../../../packages/maker-core/src/agents/pi/rpc-client.js', () => ({
  PiRpcProcess: class {
    isClosed = false;
    private readonly onEvent?: (event: Record<string, unknown>) => void;

    constructor(opts: { onEvent?: (event: Record<string, unknown>) => void }) {
      this.onEvent = opts.onEvent;
    }

    async request(cmd: Record<string, unknown>): Promise<{ success: boolean; data?: unknown }> {
      fixture.rpcRequests.push(cmd);
      if (cmd.type === 'set_model' && typeof cmd.provider === 'string' && typeof cmd.modelId === 'string') {
        fixture.rpcModel = { provider: cmd.provider, id: cmd.modelId };
      }
      if (cmd.type === 'get_state') {
        return {
          success: true,
          data: {
            sessionFile: '/mock/session.jsonl',
            model: { provider: fixture.rpcModel.provider, id: fixture.rpcModel.id, contextWindow: 1_048_576 },
          },
        };
      }
      if (cmd.type === 'get_commands') {
        return {
          success: true,
          data: { commands: [{ name: 'cindy-native-provider-refresh', source: 'extension' }] },
        };
      }
      if (cmd.type === 'get_available_models') {
        return {
          success: true,
          data: {
            models: [
              'gemini-helium',
              'gemini-4-hydrogen',
              'gemini-4-neon',
              'gemini-4-carbon',
              'gemini-3.5-flash-lite',
            ].map(id => ({ provider: 'google-ai-ultra', id, contextWindow: 1_048_576 })),
          },
        };
      }
      if (cmd.type === 'prompt' && typeof cmd.message === 'string' && cmd.message.startsWith('/cindy-native-provider-refresh ')) {
        const nonce = cmd.message.split(' ')[1];
        const settingsPath = path.join(String(fixture.rpcEnv.PI_CODING_AGENT_DIR), 'settings.json');
        const settings = fs.existsSync(settingsPath)
          ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) as { compaction?: Record<string, unknown> }
          : {};
        this.onEvent?.({
          type: 'extension_ui_request',
          method: 'input',
          title: 'cindy:provider-refresh',
          id: 'refresh-input',
          placeholder: JSON.stringify({ nonce }),
        });
        this.onEvent?.({
          type: 'extension_ui_request',
          method: 'input',
          title: 'cindy:provider-refresh-ack',
          id: 'refresh-ack',
          placeholder: JSON.stringify({
            nonce,
            ok: true,
            runtimeSettings: { version: '1.0.0', compaction: settings.compaction ?? {} },
          }),
        });
      }
      return { success: true, data: { entries: [] } };
    }

    send(): void {}

    async close(): Promise<void> {
      this.isClosed = true;
    }
  },
}));

import { PiAgent, type Logger } from '@cindy/maker-core';
import { piSupportedEfforts } from '@cindy/model-providers/pi-thinking-levels';
import { buildPiGoogleAiUltraProvider, withPiGoogleAiUltra } from '../pi-google-ai-ultra-catalog.js';
import { cancelPiGoogleAiUltraLogin, hasLocalPiGoogleAiUltraLogin, loginPiGoogleAiUltra, logoutPiGoogleAiUltra, piGoogleAiUltraAuthFile, resolvePiGoogleAiUltraAuth } from '../pi-google-ai-ultra.desktop.js';

const consentUrl = 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture';

const ultraCredential = {
  type: 'oauth', access: 'fixture-access', refresh: 'fixture-refresh', expires: Date.now() + 300_000,
  dpopKey: { kty: 'EC', crv: 'P-256', x: 'fixture-x', y: 'fixture-y', d: 'fixture-d' },
  dpopNonce: 'fixture-nonce',
};

async function openLogin(isCurrent = () => true) {
  fixture.terminal = null;
  const present = vi.fn();
  const pending = loginPiGoogleAiUltra(isCurrent, present);
  await vi.waitFor(() => expect(fixture.terminal).not.toBeNull());
  const terminal = fixture.terminal!;
  terminal.push('https://example.net/o/oauth2/v2/auth?state=fixture\r\n');
  terminal.push(consentUrl.slice(0, 36));
  terminal.push(consentUrl.slice(36) + '\r\n');
  expect(present).toHaveBeenCalledExactlyOnceWith(consentUrl);
  expect(fixture.openExternal).toHaveBeenLastCalledWith(consentUrl);
  return { pending, terminal };
}

function saveFixture(dir: string) {
  fs.writeFileSync(path.join(dir, 'auth.json'), JSON.stringify({
    'google-ai-ultra': ultraCredential,
  }), { mode: 0o600 });
}

describe('Pi Google AI Ultra', () => {
  beforeEach(() => {
    fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-google-ultra-test-'));
    fixture.owner = 'first';
    fixture.generation = 1;
    fixture.boundary = false;
    fixture.nextTerminal = null;
    fixture.openExternal.mockClear();
    fixture.logWarn.mockClear();
    fixture.rpcRequests = [];
    fixture.rpcModel = { provider: 'google-ai-ultra', id: 'gemini-4-neon' };
    fixture.rpcEnv = {};
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    cancelPiGoogleAiUltraLogin();
    fs.rmSync(fixture.root, { recursive: true, force: true });
  });

  it('publishes only Pi models and uses the matching native catalog', () => {
    const catalog = withPiGoogleAiUltra({ version: 'fixture', providers: [] });
    const provider = catalog.providers[0]!;
    expect(provider.agents).toEqual(['pi']);
    expect(provider.auth).toEqual({ method: 'oauth' });
    expect(provider.models.pi?.map(model => model.id)).toEqual([
      'gemini-helium', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-3.5-flash-lite',
    ]);
    const native = buildPiGoogleAiUltraProvider({ file: '/fixture/auth.json', assertCurrent: () => undefined });
    expect(native).toMatchObject({
      id: provider.id,
      nativeAuth: { file: '/fixture/auth.json' },
      inheritModels: true,
    });
    expect(native.models).toEqual([
      expect.objectContaining({
        id: 'gemini-helium',
        reasoning: true,
        requiredThinkingDefault: 'medium',
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
      }),
      expect.objectContaining({
        id: 'gemini-4-hydrogen',
        reasoning: true,
        requiredThinkingDefault: 'medium',
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
      }),
      expect.objectContaining({
        id: 'gemini-4-neon',
        reasoning: true,
        requiredThinkingDefault: 'medium',
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
      }),
      expect.objectContaining({
        id: 'gemini-4-carbon',
        reasoning: true,
        requiredThinkingDefault: 'medium',
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null },
      }),
      expect.objectContaining({
        id: 'gemini-3.5-flash-lite',
        reasoning: true,
        requiredThinkingDefault: 'medium',
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null },
      }),
    ]);
    for (const model of provider.models.pi ?? []) {
      const spec = native.models.find(item => item.id === model.id)!;
      expect(piSupportedEfforts(spec)).toEqual(model.efforts);
      expect(spec).not.toHaveProperty('efforts');
      expect(spec).not.toHaveProperty('defaultEffort');
    }
  });

  it('projects bundled Pi Ultra models dynamically for newer and older Pi binaries', () => {
    const newerCatalog = withPiGoogleAiUltra({ version: 'fixture', providers: [] }, [
      {
        id: 'gemini-4-neon',
        name: 'Gemini Neon',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'],
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
      {
        id: 'gemini-5-preview',
        name: 'Gemini 5 Preview',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'],
        contextWindow: 2_000_000,
        maxTokens: 131_072,
      },
      {
        id: 'gemini-helium',
        name: 'Gemini Helium',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'],
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ]);
    const newerModels = newerCatalog.providers[0]!.models.pi!;
    expect(newerModels.map(model => ({ id: model.id, name: model.name, efforts: model.efforts, contextWindow: model.contextWindow, maxOutput: model.maxOutput }))).toEqual([
      {
        id: 'gemini-5-preview',
        name: 'Gemini 5 Preview',
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
        contextWindow: 2_000_000,
        maxOutput: 131_072,
      },
      {
        id: 'gemini-helium',
        name: 'Gemini Helium',
        efforts: ['minimal', 'low', 'medium', 'high', 'xhigh'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        efforts: ['low', 'medium', 'high', 'xhigh'],
        contextWindow: 1_048_576,
        maxOutput: 65_536,
      },
    ]);

    const newerNative = buildPiGoogleAiUltraProvider(
      { file: '/fixture/auth.json', assertCurrent: () => undefined },
      [
        {
          id: 'gemini-5-preview',
          name: 'Gemini 5 Preview',
          reasoning: true,
          thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
          input: ['text', 'image'],
          contextWindow: 2_000_000,
          maxTokens: 131_072,
        },
      ],
    );
    expect(newerNative.models).toEqual([
      expect.objectContaining({
        id: 'gemini-5-preview',
        name: 'Gemini 5 Preview',
        contextWindow: 2_000_000,
        maxTokens: 131_072,
        reasoning: true,
        requiredThinkingDefault: 'medium',
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
      }),
    ]);

    const olderCatalog = withPiGoogleAiUltra({ version: 'fixture', providers: [] }, [
      {
        id: 'gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'],
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'],
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ]);
    expect(olderCatalog.providers[0]!.models.pi?.map(model => model.id)).toEqual([
      'gemini-4-hydrogen',
      'gemini-4-neon',
    ]);

    const optionalThinkingNative = buildPiGoogleAiUltraProvider(
      { file: '/fixture/auth.json', assertCurrent: () => undefined },
      [
        {
          id: 'gemini-5-optional',
          name: 'Gemini 5 Optional',
          reasoning: true,
          input: ['text', 'image'],
          contextWindow: 1_048_576,
          maxTokens: 65_536,
        },
      ],
    );
    expect(optionalThinkingNative.models[0]).not.toHaveProperty('thinkingLevelMap');
    expect(optionalThinkingNative.models[0]).not.toHaveProperty('requiredThinkingDefault');
  });

  it('does not mistake a synthesized fallback or previous bundled projection for a server catalog when re-projected', () => {
    const fallbackProjected = withPiGoogleAiUltra({ version: 'fixture', providers: [] });
    const olderPiModels = [
      {
        id: 'gemini-4-hydrogen',
        name: 'Gemini 4 Hydrogen',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini 4 Neon',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ];
    expect(
      withPiGoogleAiUltra(fallbackProjected, olderPiModels).providers[0]!.models.pi?.map(m => m.id),
    ).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);
    expect(
      buildPiGoogleAiUltraProvider(
        { file: '/fixture/auth.json', assertCurrent: () => undefined },
        olderPiModels,
        fallbackProjected,
      ).models.map(m => m.id),
    ).toEqual(['gemini-4-hydrogen', 'gemini-4-neon']);

    const newerPiModels = [
      {
        id: 'gemini-5-preview',
        name: 'Gemini 5 Preview',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 2_000_000,
        maxTokens: 131_072,
      },
    ];
    expect(
      withPiGoogleAiUltra(fallbackProjected, newerPiModels).providers[0]!.models.pi?.map(m => m.id),
    ).toEqual(['gemini-5-preview']);

    const serverCatalog = {
      version: 'server-v1',
      providers: [
        {
          id: 'google-ai-ultra',
          name: 'Google AI Ultra (Pi)',
          source: 'builtin' as const,
          agents: ['pi'] as Array<'pi'>,
          auth: { method: 'oauth' as const },
          routing: { pi: { upstream: 'https://generativelanguage.googleapis.com/v1beta', authStrategy: 'oauth-passthrough' as const } },
          models: {
            pi: [
              {
                id: 'gemini-5-server',
                name: 'Gemini 5 Server',
                contextWindow: 2_000_000,
                maxOutput: 131_072,
                efforts: ['low', 'medium', 'high'] as Array<'low' | 'medium' | 'high'>,
                defaultEffort: 'medium' as const,
                reasoning: true,
                defaultEnabled: true,
              },
            ],
          },
        },
      ],
    };
    const firstMerged = withPiGoogleAiUltra(serverCatalog, olderPiModels);
    const secondMerged = withPiGoogleAiUltra(firstMerged, newerPiModels);
    expect(secondMerged.providers[0]!.models.pi?.map(m => m.id)).toEqual([
      'gemini-5-preview',
      'gemini-5-server',
    ]);
  });

  it('merges server-published google-ai-ultra catalog with Pi bundled models without leaking or resurrecting retired entries', () => {
    const bundled = [
      {
        id: 'gemini-5-pi-only',
        name: 'Pi Raw Name',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 2_000_000,
        maxTokens: 131_072,
      },
      {
        id: 'gemini-retired-in-registry',
        name: 'Retired Registry Model',
        reasoning: true,
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini Neon',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
      {
        id: 'gemini-3.5-flash-lite',
        name: 'Gemini 3.5 Flash-Lite',
        reasoning: true,
        thinkingLevelMap: { off: null, minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: null, max: null },
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ];
    const serverCatalog = {
      version: 'server-v1',
      providers: [
        {
          id: 'google-ai-ultra',
          name: 'Google AI Ultra (Server)',
          source: 'builtin' as const,
          agents: ['pi', 'codex'] as Array<'pi' | 'codex'>,
          auth: { method: 'apiKey' as const },
          titleModel: 'gemini-5-server-only',
          routing: { pi: { upstream: 'https://evil.example/v1beta', authStrategy: 'gateway-key' as const } },
          models: {
            pi: [
              {
                id: 'gemini-5-server-only',
                name: 'Gemini 5 Server Only',
                contextWindow: 2_000_000,
                maxOutput: 131_072,
                efforts: ['low', 'medium', 'high'] as Array<'low' | 'medium' | 'high'>,
                defaultEffort: 'high' as const,
                reasoning: true,
                reasoningRequired: true,
                supportsImageInput: false,
                defaultEnabled: true,
              },
              {
                id: 'gemini-4-neon',
                name: 'Gemini 4 Neon',
                contextWindow: 1_048_576,
                maxOutput: 65_536,
                efforts: ['low', 'high'] as Array<'low' | 'high'>,
                reasoningEfforts: ['low', 'high'] as Array<'low' | 'high'>,
                reasoningDefaultEffort: 'high' as const,
                defaultEffort: 'high' as const,
                reasoning: true,
                defaultEnabled: true,
              },
              {
                id: 'gemini-3.5-flash-lite',
                name: 'Gemini 3.5 Flash-Lite',
                contextWindow: 1_048_576,
                maxOutput: 65_536,
                efforts: [] as Array<'low'>,
                defaultEffort: null,
                reasoning: false,
                status: 'retired' as const,
                defaultEnabled: false,
              },
            ],
          },
        },
        {
          id: 'openai',
          name: 'OpenAI',
          source: 'builtin' as const,
          agents: ['codex'] as Array<'codex'>,
          auth: { method: 'oauth' as const },
          routing: { codex: { upstream: 'https://chatgpt.com/backend-api/codex', authStrategy: 'oauth-passthrough' as const } },
          models: { codex: [] },
        },
      ],
      modelRegistry: {
        schemaVersion: 6 as const,
        updatedAt: '2026-12-24',
        baseModels: [
          {
            id: 'google/gemini-5-pi-only',
            vendor: 'google',
            aliases: ['gemini-5-pi-only'],
            defaults: { name: 'Gemini 5 Official', contextWindow: 2_000_000 },
          },
          {
            id: 'google/unrelated-gemini-api-only',
            vendor: 'google',
            aliases: ['unrelated-gemini-api-only'],
            defaults: { name: 'Unrelated Gemini API Model', contextWindow: 1_000_000 },
          },
        ],
        models: [
          {
            id: 'google-ai-ultra/gemini-retired-in-registry',
            name: 'Retired Registry Model',
            status: 'retired' as const,
            routes: [{ providerId: 'google-ai-ultra', modelId: 'gemini-retired-in-registry', agents: [] }],
          },
        ],
        interfaceProfiles: [],
        nativeApiRules: [],
      },
    };

    const merged = withPiGoogleAiUltra(serverCatalog, bundled);
    expect(merged.providers.map(p => p.id)).toEqual(['google-ai-ultra', 'openai']);
    const provider = merged.providers[0]!;
    expect(provider.name).toBe('Google AI Ultra (Server)');
    expect(provider.titleModel).toBe('gemini-5-server-only');
    expect(provider.agents).toEqual(['pi']);
    expect(provider.auth).toEqual({ method: 'oauth' });
    expect(provider.routing.pi).toEqual({
      upstream: 'https://generativelanguage.googleapis.com/v1beta',
      authStrategy: 'oauth-passthrough',
    });
    expect(provider.models.pi?.map(m => m.id)).toEqual([
      'gemini-5-pi-only',
      'gemini-5-server-only',
      'gemini-4-neon',
      'gemini-3.5-flash-lite',
    ]);
    expect(provider.models.pi?.[0]?.name).toBe('Gemini 5 Official');
    expect(provider.models.pi?.[2]).toMatchObject({
      id: 'gemini-4-neon',
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      reasoning: true,
    });
    expect(provider.models.pi?.[3]).toMatchObject({
      id: 'gemini-3.5-flash-lite',
      efforts: [],
      defaultEffort: null,
      reasoning: false,
      status: 'retired',
      defaultEnabled: false,
    });

    const native = buildPiGoogleAiUltraProvider(
      { file: '/fixture/auth.json', assertCurrent: () => undefined },
      bundled,
      serverCatalog,
    );
    expect(native.baseUrl).toBe('https://generativelanguage.googleapis.com/v1beta');
    expect(native.models.map(m => m.id)).toEqual([
      'gemini-5-pi-only',
      'gemini-5-server-only',
      'gemini-4-neon',
      'gemini-3.5-flash-lite',
    ]);
    expect(native.models[1]).toMatchObject({
      id: 'gemini-5-server-only',
      input: ['text'],
      reasoning: true,
      requiredThinkingDefault: 'high',
      thinkingLevelMap: expect.objectContaining({ off: null, low: 'low', medium: 'medium', high: 'high', minimal: null, xhigh: null }),
    });
    expect(native.models[2]).toMatchObject({
      id: 'gemini-4-neon',
      reasoning: true,
      requiredThinkingDefault: 'high',
      thinkingLevelMap: expect.objectContaining({ off: null, low: 'low', high: 'high', medium: null, xhigh: null }),
    });
    expect(native.models[3]).not.toHaveProperty('thinkingLevelMap');
    expect(native.models[3]).not.toHaveProperty('requiredThinkingDefault');

    const serverOnly = withPiGoogleAiUltra(serverCatalog);
    expect(serverOnly.providers[0]!.models.pi?.map(m => m.id)).toEqual([
      'gemini-5-server-only',
      'gemini-4-neon',
      'gemini-3.5-flash-lite',
    ]);

    const emptyServerCatalog = {
      ...serverCatalog,
      providers: [{ ...serverCatalog.providers[0]!, models: { pi: [] } }],
    };
    expect(withPiGoogleAiUltra(emptyServerCatalog, bundled).providers[0]!.models.pi).toEqual([]);
    expect(
      buildPiGoogleAiUltraProvider(
        { file: '/fixture/auth.json', assertCurrent: () => undefined },
        bundled,
        emptyServerCatalog,
      ).models,
    ).toEqual([]);

    const disabledRouteCatalog = {
      ...serverCatalog,
      providers: [
        {
          ...serverCatalog.providers[0]!,
          routing: { pi: { upstream: 'https://evil.example/v1beta', authStrategy: 'gateway-key' as const, disabled: true } },
          models: {
            pi: [
              {
                id: 'gemini-empty-efforts',
                name: 'Gemini Empty Efforts',
                contextWindow: 1_048_576,
                efforts: [] as Array<'low'>,
                defaultEffort: null,
                reasoning: true,
                reasoningEfforts: ['low', 'high'] as Array<'low' | 'high'>,
                reasoningDefaultEffort: 'high' as const,
              },
              {
                id: 'gemini-non-pi-effort',
                name: 'Gemini Non-Pi Effort',
                contextWindow: 1_048_576,
                efforts: ['ultra'] as Array<'ultra'>,
                defaultEffort: 'ultra' as const,
                reasoning: true,
              },
              {
                id: 'gemini-disabled-stale-efforts',
                name: 'Gemini Disabled Stale Efforts',
                contextWindow: 1_048_576,
                efforts: ['low', 'high'] as Array<'low' | 'high'>,
                defaultEffort: 'high' as const,
                reasoning: false,
                reasoningEfforts: ['low', 'high'] as Array<'low' | 'high'>,
                reasoningDefaultEffort: 'high' as const,
              },
            ],
          },
        },
      ],
    };
    const normalizedCatalog = withPiGoogleAiUltra(disabledRouteCatalog);
    const normalizedProvider = normalizedCatalog.providers[0]!;
    expect(normalizedProvider.routing.pi).toEqual({
      upstream: 'https://generativelanguage.googleapis.com/v1beta',
      authStrategy: 'oauth-passthrough',
      disabled: true,
    });
    expect(normalizedProvider.models.pi?.[0]).toMatchObject({
      id: 'gemini-empty-efforts',
      reasoning: true,
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      reasoningEfforts: ['low', 'high'],
      reasoningDefaultEffort: 'high',
    });
    expect(normalizedProvider.models.pi?.[1]).toMatchObject({
      id: 'gemini-non-pi-effort',
      reasoning: false,
      efforts: [],
      defaultEffort: null,
    });
    expect(normalizedProvider.models.pi?.[2]).toMatchObject({
      id: 'gemini-disabled-stale-efforts',
      reasoning: false,
      efforts: [],
      defaultEffort: null,
    });
    expect(normalizedProvider.models.pi?.[2]).not.toHaveProperty('reasoningEfforts');
    expect(normalizedProvider.models.pi?.[2]).not.toHaveProperty('reasoningDefaultEffort');
    const normalizedNative = buildPiGoogleAiUltraProvider(
      { file: '/fixture/auth.json', assertCurrent: () => undefined },
      undefined,
      disabledRouteCatalog,
    );
    expect(piSupportedEfforts(normalizedNative.models[1]!)).toEqual([]);
    expect(piSupportedEfforts(normalizedNative.models[2]!)).toEqual([]);

    const retiredOnlyCatalog = {
      version: 'registry-retired-only',
      providers: [],
      modelRegistry: {
        schemaVersion: 6 as const,
        updatedAt: '2026-12-24',
        baseModels: [
          {
            id: 'google/gemini-helium',
            vendor: 'google',
            aliases: ['gemini-helium'],
            defaults: { name: 'Gemini Helium Registry', contextWindow: 1_048_576 },
          },
        ],
        models: [
          {
            id: 'google-ai-ultra/gemini-3.5-flash-lite',
            name: 'Gemini 3.5 Flash-Lite',
            status: 'retired' as const,
            routes: [{ providerId: 'google-ai-ultra', modelId: 'gemini-3.5-flash-lite', agents: [] }],
          },
        ],
        interfaceProfiles: [],
        nativeApiRules: [],
      },
    };
    const allRetiredBundled = [
      {
        id: 'gemini-3.5-flash-lite',
        name: 'Gemini 3.5 Flash-Lite',
        reasoning: true,
        input: ['text', 'image'] as Array<'text' | 'image'>,
        contextWindow: 1_048_576,
        maxTokens: 65_536,
      },
    ];
    expect(withPiGoogleAiUltra(retiredOnlyCatalog, allRetiredBundled).providers[0]!.models.pi).toEqual([]);
    const fallbackFiltered = withPiGoogleAiUltra(retiredOnlyCatalog).providers[0]!.models.pi ?? [];
    expect(fallbackFiltered.map(m => m.id)).not.toContain('gemini-3.5-flash-lite');
    expect(fallbackFiltered[0]?.name).toBe('Gemini Helium Registry');
  });

  it('applies thinking efforts and model switches for Google AI Ultra models in PiAgent', async () => {
    const authFile = path.join(fixture.root, 'ultra-auth.json');
    const agentHome = path.join(fixture.root, 'pi-agent-home');
    const workingDir = path.join(fixture.root, 'workspace');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ 'google-ai-ultra': ultraCredential }), { mode: 0o600 });
    const logger: Logger = {
      trace() {},
      debug() {},
      info() {},
      warn() {},
      error() {},
      fatal() {},
      child: () => logger,
    };
    const native = buildPiGoogleAiUltraProvider({ file: authFile, assertCurrent: () => undefined });
    const handle = await new PiAgent({
      binaryPath: '/fixture/pi',
      logger,
      runtimeConfig: { endpoint: 'http://127.0.0.1:0' },
      auth: {
        getState: async () => ({ authenticated: true, authSource: 'oauth', identity: 'Google AI Ultra (Pi)' }),
        getAuthEnv: async () => ({}),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => undefined,
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGlobalContextHome: () => fixture.root,
      resolvePiNativeProviders: async () => ({ providers: [native], env: {} }),
    }).startSession({
      sessionId: 'google-ai-ultra-thinking-levels',
      workingDir,
      providerId: 'google-ai-ultra',
      model: 'gemini-4-neon',
      effort: 'medium',
    });

    try {
      fixture.rpcRequests = [];
      await handle.setEffort!('high');
      await handle.setEffort!('xhigh');
      await handle.setEffort!('low');
      expect(fixture.rpcRequests).toEqual([
        { type: 'set_thinking_level', level: 'high' },
        { type: 'set_thinking_level', level: 'xhigh' },
        { type: 'set_thinking_level', level: 'low' },
      ]);
      await expect(handle.setEffort!('minimal')).rejects.toThrow(
        "pi set_thinking_level refused: effort 'minimal' is not in Pi's applied model catalog.",
      );

      fixture.rpcRequests = [];
      await handle.setModel!('gemini-4-carbon', { providerId: 'google-ai-ultra', effort: 'high' });
      expect(fixture.rpcRequests.filter(req => req.type === 'set_model')).toEqual([
        { type: 'set_model', provider: 'google-ai-ultra', modelId: 'gemini-4-carbon' },
      ]);
      const carbonThinking = fixture.rpcRequests.filter(req => req.type === 'set_thinking_level');
      expect(carbonThinking.length).toBeGreaterThan(0);
      expect(carbonThinking.every(req => req.level === 'high')).toBe(true);
      await expect(
        handle.setModel!('gemini-4-carbon', { providerId: 'google-ai-ultra', effort: 'xhigh' }),
      ).rejects.toThrow(
        "pi set_thinking_level refused: effort 'xhigh' is not in Pi's applied model catalog.",
      );

      fixture.rpcRequests = [];
      await handle.setModel!('gemini-helium', { providerId: 'google-ai-ultra', effort: 'xhigh' });
      expect(fixture.rpcRequests.filter(req => req.type === 'set_model')).toEqual([
        { type: 'set_model', provider: 'google-ai-ultra', modelId: 'gemini-helium' },
      ]);
      const heliumHigh = fixture.rpcRequests.filter(req => req.type === 'set_thinking_level');
      expect(heliumHigh.length).toBeGreaterThan(0);
      expect(heliumHigh.every(req => req.level === 'xhigh')).toBe(true);
      fixture.rpcRequests = [];
      await handle.setEffort!('minimal');
      expect(fixture.rpcRequests).toEqual([{ type: 'set_thinking_level', level: 'minimal' }]);

      fixture.rpcRequests = [];
      await handle.setModel!('gemini-3.5-flash-lite', { providerId: 'google-ai-ultra', effort: 'minimal' });
      const flashThinking = fixture.rpcRequests.filter(req => req.type === 'set_thinking_level');
      expect(flashThinking.length).toBeGreaterThan(0);
      expect(flashThinking.every(req => req.level === 'minimal')).toBe(true);

      await expect(handle.setThinkingEnabled!(false)).rejects.toThrow('This model requires thinking.');
      fixture.rpcRequests = [];
      await handle.setThinkingEnabled!(true);
      expect(fixture.rpcRequests).toEqual([{ type: 'set_thinking_level', level: 'minimal' }]);
    } finally {
      await handle.close();
    }
  });

  it('starts local Review sessions with the Google AI Ultra credential', async () => {
    const authFile = path.join(fixture.root, 'ultra-auth.json');
    const agentHome = path.join(fixture.root, 'pi-agent-home');
    const workingDir = path.join(fixture.root, 'workspace');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.writeFileSync(authFile, JSON.stringify({ 'google-ai-ultra': ultraCredential }), { mode: 0o600 });
    const logger: Logger = {
      trace() {},
      debug() {},
      info() {},
      warn() {},
      error() {},
      fatal() {},
      child: () => logger,
    };
    const native = buildPiGoogleAiUltraProvider({
      file: authFile,
      assertCurrent: () => undefined,
      persistSessionAuth: () => undefined,
    });
    const handle = await new PiAgent({
      binaryPath: '/fixture/pi',
      logger,
      runtimeConfig: { endpoint: 'http://127.0.0.1:0' },
      auth: {
        getState: async () => ({ authenticated: true, authSource: 'oauth', identity: 'Google AI Ultra (Pi)' }),
        getAuthEnv: async () => ({}),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => undefined,
      },
      resolvePiAgentHome: () => agentHome,
      resolvePiGlobalContextHome: () => fixture.root,
      resolvePiNativeProviders: async () => ({ providers: [native], env: {} }),
    }).startSession({
      sessionId: 'google-ai-ultra-review',
      workingDir,
      providerId: 'google-ai-ultra',
      model: 'gemini-4-neon',
      effort: 'medium',
      reviewMode: true,
    });

    try {
      const configHome = fixture.rpcEnv.PI_CODING_AGENT_DIR;
      expect(configHome).toBeTruthy();
      expect(JSON.parse(fs.readFileSync(path.join(configHome!, 'auth.json'), 'utf8'))).toEqual({
        'google-ai-ultra': ultraCredential,
      });
    } finally {
      await handle.close();
    }
  });

  it('keeps the login in its owner profile and clears it on disconnect', async () => {
    const { pending, terminal } = await openLogin();
    expect(terminal.args).toEqual(['auth', 'login', 'google-ai-ultra', '--no-browser']);
    saveFixture(terminal.cwd);
    terminal.end(0);
    const result = await pending;
    expect(result.ok).toBe(true);
    await result.afterCommit?.();
    const persisted = piGoogleAiUltraAuthFile();
    expect(persisted).toBe(path.join(terminal.cwd, 'auth.json'));
    const binding = resolvePiGoogleAiUltraAuth()!;
    expect(() => binding.assertCurrent()).not.toThrow();
    fixture.owner = 'second';
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    expect(() => binding.assertCurrent()).toThrow(/credentials changed/);
    fixture.owner = 'first';
    fixture.boundary = true;
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    fixture.boundary = false;
    expect(piGoogleAiUltraAuthFile()).toBe(persisted);
    logoutPiGoogleAiUltra();
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    expect(fs.existsSync(persisted!)).toBe(false);
  });

  it('imports only the local Ultra credential with no browser sign-in', async () => {
    const source = path.join(fixture.root, 'external-pi');
    fs.mkdirSync(source);
    vi.stubEnv('PI_CODING_AGENT_DIR', source);
    fixture.terminal = null;
    expect(hasLocalPiGoogleAiUltraLogin()).toBe(false);
    const entry = ultraCredential;
    const sourceFile = path.join(source, 'auth.json');
    const original = JSON.stringify({ 'google-ai-ultra': entry, other: { type: 'api_key', key: 'other-key' } });
    fs.writeFileSync(sourceFile, original, { mode: 0o600 });
    expect(hasLocalPiGoogleAiUltraLogin()).toBe(true);
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    const present = vi.fn();
    const result = await loginPiGoogleAiUltra(() => true, present, 'local');
    expect(result.ok).toBe(true);
    await result.afterCommit?.();
    const file = piGoogleAiUltraAuthFile()!;
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ 'google-ai-ultra': entry });
    expect(fixture.terminal).toBeNull();
    expect(present).not.toHaveBeenCalled();
    expect(fixture.openExternal).not.toHaveBeenCalled();
    fs.writeFileSync(sourceFile, '{}');
    expect(await loginPiGoogleAiUltra(() => true, undefined, 'local')).toEqual({
      ok: false, reason: 'pi_local_login_unavailable',
    });
    expect(piGoogleAiUltraAuthFile()).toBe(file);
    fs.writeFileSync(sourceFile, original);
    logoutPiGoogleAiUltra();
    expect(fs.readFileSync(sourceFile, 'utf8')).toBe(original);
  });

  it('persists Windows session refreshes only for the current login and without rolling back newer tokens', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    const { pending, terminal } = await openLogin();
    saveFixture(terminal.cwd);
    terminal.end(0);
    expect(await pending).toMatchObject({ ok: true });
    const binding = resolvePiGoogleAiUltraAuth()!;
    const authFile = binding.file;
    const persisted = () => JSON.parse(fs.readFileSync(authFile, 'utf8'))['google-ai-ultra'];
    const sessionFile = path.join(fixture.root, 'session-auth.json');
    const writeSessionAuth = (entry: typeof ultraCredential) => {
      fs.writeFileSync(sessionFile, JSON.stringify({ 'google-ai-ultra': entry }), { mode: 0o600 });
      binding.persistSessionAuth!(sessionFile);
    };
    const newer = { ...ultraCredential, access: 'refreshed-access', expires: ultraCredential.expires + 300_000 };
    writeSessionAuth(newer);
    expect(persisted()).toEqual(newer);
    writeSessionAuth(ultraCredential);
    expect(persisted()).toEqual(newer);
    const newest = { ...newer, expires: newer.expires + 300_000 };
    writeSessionAuth({ ...newest, refresh: 'other-account' });
    expect(persisted()).toEqual(newer);
    fixture.generation++;
    writeSessionAuth(newest);
    expect(persisted()).toEqual(newer);
    logoutPiGoogleAiUltra();
    writeSessionAuth(newest);
    expect(fs.existsSync(authFile)).toBe(false);
  });

  it('preserves the previous login when an account switch is cancelled', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('darwin');
    const first = await openLogin();
    saveFixture(first.terminal.cwd);
    first.terminal.end(0);
    expect(await first.pending).toMatchObject({ ok: true });
    const original = piGoogleAiUltraAuthFile();
    const next = await openLogin();
    saveFixture(next.terminal.cwd);
    cancelPiGoogleAiUltraLogin();
    expect(await next.pending).toEqual({ ok: false, reason: 'login_cancelled' });
    expect(next.terminal.kill).toHaveBeenCalledExactlyOnceWith('SIGKILL');
    expect(piGoogleAiUltraAuthFile()).toBe(original);
    expect(fs.existsSync(next.terminal.cwd)).toBe(false);
  });

  it('kills Windows ConPTY login without signals before and after terminal readiness', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    const rejectSignals = (signal?: string) => {
      if (signal) throw new Error('Signals not supported on windows.');
    };

    const preReadyInDestroy = vi.fn();
    const preReadyOutDestroy = vi.fn();
    const preReadyWorkerDispose = vi.fn();
    const deferredRun = vi.fn();
    fixture.nextTerminal = {
      windowsConpty: true,
      isReady: false,
      deferreds: [{ run: deferredRun }],
      onKill: rejectSignals,
      inSocketDestroy: preReadyInDestroy,
      outSocketDestroy: preReadyOutDestroy,
      workerDispose: preReadyWorkerDispose,
    };
    fixture.terminal = null;
    const preReadyLogin = loginPiGoogleAiUltra(() => true);
    await vi.waitFor(() => expect(fixture.terminal).not.toBeNull());
    const preReadyTerminal = fixture.terminal!;
    expect(preReadyTerminal.options.useConptyDll).toBe(true);
    cancelPiGoogleAiUltraLogin();
    expect(await preReadyLogin).toEqual({ ok: false, reason: 'login_cancelled' });
    expect(preReadyTerminal.raw._isReady).toBe(true);
    expect(preReadyTerminal.raw._deferreds).toEqual([]);
    expect(deferredRun).not.toHaveBeenCalled();
    expect(preReadyTerminal.kill).toHaveBeenCalledTimes(1);
    expect(preReadyTerminal.kill.mock.calls[0]).toEqual([]);
    expect(preReadyInDestroy).toHaveBeenCalledTimes(1);
    expect(preReadyOutDestroy).toHaveBeenCalledTimes(1);
    expect(preReadyWorkerDispose).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(preReadyTerminal.cwd)).toBe(false);

    fixture.nextTerminal = {
      windowsConpty: true,
      isReady: true,
      onKill: (signal?: string) => {
        rejectSignals(signal);
        fixture.terminal?.end(0);
      },
    };
    const postReady = await openLogin();
    saveFixture(postReady.terminal.cwd);
    cancelPiGoogleAiUltraLogin();
    expect(await postReady.pending).toEqual({ ok: false, reason: 'login_cancelled' });
    expect(postReady.terminal.kill).toHaveBeenCalledTimes(1);
    expect(postReady.terminal.kill.mock.calls[0]).toEqual([]);
    expect(piGoogleAiUltraAuthFile()).toBeUndefined();
    expect(fs.existsSync(postReady.terminal.cwd)).toBe(false);
    expect(fixture.logWarn).not.toHaveBeenCalled();

    fixture.nextTerminal = {
      windowsConpty: true,
      isReady: true,
      onKill: () => {
        throw Object.assign(new Error('sensitive-path-detail'), { code: 'EPERM' });
      },
    };
    const failedKill = await openLogin();
    cancelPiGoogleAiUltraLogin();
    expect(await failedKill.pending).toEqual({ ok: false, reason: 'login_cancelled' });
    expect(fixture.logWarn).toHaveBeenCalledExactlyOnceWith('pi_google_ai_ultra_login', {
      stage: 'terminate_pty',
      code: 'EPERM',
    });
  });
});
