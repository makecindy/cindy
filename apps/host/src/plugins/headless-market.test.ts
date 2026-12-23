import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { configureGhostSnapshotProcess } from '../../../desktop/src/main/cindy-brain/ghostSnapshotCapability.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import type { ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import { extractIpcError } from '../../../desktop/src/shared/ipcError.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGhostManager } from '../plugins-installed.js';
import { parsePluginsCommand, PluginsCliUsageError, runPluginsCommand } from '../plugins-cli.js';
import { createSnapshotProcess } from '../snapshot-process.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { parseServiceAction } from '../unattended/cli.js';
import { createHostPluginGateway } from './gateway.js';
import { createHostHeadlessPluginMarket } from './headless-market.js';
import { createHostPluginRuntime } from './runtime.js';

const OWNER_ID = 'headless-market-owner';
const PLUGIN_ID = 'cc2e5533ee85457dbde37feb1';
const RELEASE_ID = 'cace46e0f971b949958617ebe';
const GHOST_ID = 'cindy-headless-test-plugin';
const SERVER_ROOT = 'https://plugins.invalid';
const LOG = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() { return LOG; },
};

function createPrng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(next: () => number, items: readonly T[]): T {
  return items[Math.floor(next() * items.length)]!;
}

async function createMarketFixture(t: TestContext) {
  const cleanup = lifoCleanup(t);
  const base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-headless-market-')));
  cleanup.after(() => fs.rm(base, { recursive: true, force: true }));
  const profile = path.join(base, 'profile');
  await fs.mkdir(profile, { recursive: true });
  configureHostOwner({ userDataDir: profile, ownerId: OWNER_ID });
  cleanup.after(() => commitVolatileAppSession('signed-out', null, true));
  configureAppDataDir(path.join(base, 'app-data'));
  configureGhostSnapshotProcess(createSnapshotProcess);

  const manifest = {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: GHOST_ID,
    name: 'Headless Test Plugin',
    description: 'Test marketplace plugin',
    author: 'Cindy Official',
    kind: 'chip',
    version: '1.0.0',
    entry: 'main.js',
    tools: [{ name: 'ping', description: 'Ping tool', parameters: { type: 'object' } }],
  };
  const packagePath = await writeTestCindyPackage(path.join(base, 'plugin.cindy'), manifest, { 'main.js': '' });
  const packageBytes = await fs.readFile(packagePath);
  const packageSha256 = createHash('sha256').update(packageBytes).digest('hex');

  const manager = createHostGhostManager({ userDataDir: profile, ownerId: OWNER_ID, trustedSeedRoots: [] });
  cleanup.after(() => manager.disposeNotificationIndex());
  const runtime = await createHostPluginRuntime({
    profileDir: profile,
    ownerId: OWNER_ID,
    manager,
    log: LOG,
    chromium: { available: false, code: 'CHROMIUM_START_FAILED', message: 'Chromium disabled in headless market test' },
    assets: { executablePath: undefined, bridgeSource: '', nodeWorker: '', libraryWorker: '', async close() {} },
    credentials: {
      read: () => null,
      write() { assert.fail('unexpected credential write'); },
      remove() { assert.fail('unexpected credential delete'); },
    },
    getLoginEmail: () => 'user@example.com',
    getUser: () => ({ id: OWNER_ID, membershipKind: 'personal', orgId: null, orgSlug: null } as never),
    getSession: () => undefined,
    invalidateFileConfirmations() {},
    requestFileConfirmation: async () => ({ confirmed: false, reason: 'cancelled' }),
    modelRouteSources: () => ({ localViews: async () => [], localAgents: () => [] }),
    appContext: () => ({ ok: true, context: { region: 'global', locale: 'en' } }),
    publish() {},
  });
  cleanup.after(() => runtime.close());

  const summary = {
    id: PLUGIN_ID,
    ghostId: GHOST_ID,
    scope: 'public',
    publisherKind: 'official',
    namespace: null,
    organizationId: null,
    defaultInstall: false,
    name: manifest.name,
    description: 'Test marketplace plugin',
    author: 'Cindy Official',
    currentRelease: {
      id: RELEASE_ID,
      version: manifest.version,
      sha256: packageSha256,
      sizeBytes: packageBytes.length,
      publishedAt: '2026-12-23T00:00:00.000Z',
    },
  };
  const detail = {
    ...summary,
    currentRelease: {
      ...summary.currentRelease,
      manifest: { ...manifest, namespace: null },
    },
  };
  const downloadTicket = {
    url: 'https://objects.invalid/cindy-headless-test-plugin.cindy',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    pluginId: PLUGIN_ID,
    ghostId: GHOST_ID,
    releaseId: RELEASE_ID,
    namespace: null,
    sizeBytes: packageBytes.length,
    sha256: packageSha256,
  };

  let writable = true;
  let authenticated = true;
  let token: string | null = 'synthetic-token-' + randomUUID();
  let afterMutations = 0;
  let downloadCalls = 0;
  const serverApiCalls: Array<{ route: string; options: ApiFetchOptions }> = [];

  const serverApi = async <T>(route: string, options: ApiFetchOptions): Promise<T> => {
    serverApiCalls.push({ route, options });
    const pathname = route.split('?')[0] ?? route;
    if (pathname === '/api/plugins/catalog' && (options.method ?? 'GET') === 'GET') {
      return {
        schemaVersion: 2,
        plugins: [summary],
        nextCursor: null,
        currentOrganization: null,
        counts: null,
      } as T;
    }
    if (pathname === '/api/plugins' && (options.method ?? 'GET') === 'GET') {
      return {
        schemaVersion: 2,
        plugins: [summary],
        removals: [],
        nextCursor: null,
        currentOrganization: null,
      } as T;
    }
    if (pathname === '/api/plugins/resolve' && options.method === 'POST') {
      const body = options.body as { targets?: Array<{ key: string; pluginId?: string }> } | undefined;
      const targets = body?.targets ?? [{ key: 'selected', pluginId: PLUGIN_ID }];
      return {
        schemaVersion: 2,
        results: targets.map(target => ({
          key: target.key,
          status: target.pluginId === PLUGIN_ID ? 'available' : 'unavailable',
          ...(target.pluginId === PLUGIN_ID ? { plugin: summary, matchesQuery: true } : {}),
        })),
        removals: [],
        currentOrganization: null,
      } as T;
    }
    if (pathname === `/api/plugins/${PLUGIN_ID}` && (options.method ?? 'GET') === 'GET') {
      return {
        schemaVersion: 2,
        plugin: detail,
      } as T;
    }
    if (pathname === `/api/plugins/${PLUGIN_ID}/releases/${RELEASE_ID}/download`) {
      return {
        schemaVersion: 2,
        ...downloadTicket,
      } as T;
    }
    throw new Error(`Unexpected market API route: ${options.method ?? 'GET'} ${route}`);
  };

  const downloadFetch: typeof fetch = async () => {
    downloadCalls++;
    return new Response(packageBytes, {
      status: 200,
      headers: {
        'content-type': 'application/octet-stream',
        'content-length': String(packageBytes.length),
      },
    });
  };

  const market = createHostHeadlessPluginMarket({
    runtime: () => runtime,
    serverApi,
    downloadFetch,
    endpoint: () => SERVER_ROOT,
    version: () => '0.1.200',
    packaged: () => true,
    account: () => ({ authenticated, realm: 'global' }),
    accountUser: () => ({ id: OWNER_ID, membershipKind: 'personal', orgId: null, orgSlug: null }),
    currentSessionToken: () => token,
    assertWritable: () => {
      if (!writable) throw new Error('Host profile is held');
    },
    onAfterMutation: () => {
      afterMutations++;
    },
    urlOptions: () => ({ developmentObjectOrigin: 'https://objects.invalid' }),
    log: LOG,
  });

  return {
    profile,
    runtime,
    manager,
    market,
    serverApiCalls,
    get afterMutations() { return afterMutations; },
    get downloadCalls() { return downloadCalls; },
    setWritable(value: boolean) { writable = value; },
    setAuthenticated(value: boolean) { authenticated = value; },
    setToken(value: string | null) { token = value; },
  };
}

test('headless market control enforces confirmation, installs via verified archive, and toggles enabled state', async t => {
  const fx = await createMarketFixture(t);
  const scope = { assertWritable() {} };

  const empty = await fx.market.control({ action: 'list' }, scope);
  assert.deepEqual(empty, { plugins: [] });

  const search = await fx.market.control({ action: 'search', query: 'headless' }, scope) as {
    items: Array<Record<string, unknown>>;
    hasMore: boolean;
  };
  assert.equal(search.hasMore, false);
  assert.equal(search.items.length, 1);
  assert.equal(search.items[0]?.pluginId, PLUGIN_ID);
  assert.equal(search.items[0]?.releaseId, RELEASE_ID);
  assert.equal(search.items[0]?.installState, 'not-installed');

  const unconfirmed = await fx.market.control({
    action: 'install',
    pluginId: PLUGIN_ID,
    releaseId: RELEASE_ID,
    confirmed: false,
  }, scope) as { status: string; operation: string; plugin: Record<string, unknown> };
  assert.equal(unconfirmed.status, 'confirmation-required');
  assert.equal(unconfirmed.operation, 'install');
  assert.equal(unconfirmed.plugin.pluginId, PLUGIN_ID);
  assert.equal(fx.downloadCalls, 0);
  assert.equal(fx.manager.listReadOnly().length, 0);

  await assert.rejects(
    fx.market.control({ action: 'install', pluginId: PLUGIN_ID, releaseId: 'wrong-release', confirmed: true }, scope),
    error => extractIpcError(error)?.code === 'PRECONDITION_FAILED',
  );
  assert.equal(fx.downloadCalls, 0);

  const installed = await fx.market.control({
    action: 'install',
    pluginId: PLUGIN_ID,
    releaseId: RELEASE_ID,
    confirmed: true,
  }, scope) as { status: string; deferred: boolean; plugin: Record<string, unknown> };
  assert.equal(installed.status, 'installed');
  assert.equal(installed.deferred, false);
  assert.equal(installed.plugin.ghostId, GHOST_ID);
  assert.equal(installed.plugin.enabled, true);
  assert.equal(fx.downloadCalls, 1);
  assert.equal(fx.afterMutations, 1);

  const repeat = await fx.market.control({
    action: 'install',
    pluginId: PLUGIN_ID,
    releaseId: RELEASE_ID,
    confirmed: true,
  }, scope) as { status: string; plugin: Record<string, unknown> };
  assert.equal(repeat.status, 'already-installed');
  assert.equal(repeat.plugin.ghostId, GHOST_ID);
  assert.equal(fx.downloadCalls, 1);

  const disabled = await fx.market.control({ action: 'disable', instanceId: GHOST_ID }, scope) as {
    status: string;
    plugin: Record<string, unknown>;
  };
  assert.equal(disabled.status, 'disabled');
  assert.equal(disabled.plugin.enabled, false);

  const enabled = await fx.market.control({ action: 'enable', instanceId: GHOST_ID }, scope) as {
    status: string;
    plugin: Record<string, unknown>;
  };
  assert.equal(enabled.status, 'enabled');
  assert.equal(enabled.plugin.enabled, true);

  fx.setWritable(false);
  await assert.rejects(
    fx.market.control({ action: 'install', pluginId: PLUGIN_ID, confirmed: true }, {
      assertWritable() { throw new Error('Host profile is held'); },
    }),
    /held/,
  );
});

test('headless market gateway registers ghost_market tools only when pluginMarket is provided', async t => {
  const fx = await createMarketFixture(t);
  const baseGatewayOptions = {
    runtime: fx.runtime,
    profileDir: fx.profile,
    ownerId: OWNER_ID,
    version: '0.1.200',
    credentials: { encrypt: (v: string) => v, decrypt: (v: string) => v, read: () => null },
    getSession: () => undefined,
    restoreSession: async () => assert.fail('unexpected restoreSession'),
    fileConfirmation: { request: async () => ({ confirmed: false, reason: 'cancelled' }), invalidate() {} } as never,
    requestHostPermission: async () => null,
    pluginDevices: {
      getLocalDeviceId: () => 'local-device',
      deviceLabel: (id: string) => id,
      captureCaller: () => () => {},
      captureTarget: () => () => {},
      invoke: async () => ({ ok: false }),
      withAccountAccess: async (_sid: string | undefined, work: () => Promise<unknown>) => work(),
    } as never,
    cards: {
      writeMessage: async () => assert.fail('unexpected writeMessage'),
      publishMessage() {},
      request: async () => null,
      review: async () => ({ verdict: 'block' }),
      allowPendingPage: () => false,
      captureNewInput: () => () => {},
      send: async () => assert.fail('unexpected send'),
    } as never,
  };

  const withoutMarket = createHostPluginGateway(baseGatewayOptions);
  t.after(() => withoutMarket.close());
  const withMarket = createHostPluginGateway({
    ...baseGatewayOptions,
    pluginMarket: fx.market.agentMarket,
  });
  t.after(() => withMarket.close());

  const extractToolNames = (gateway: ReturnType<typeof createHostPluginGateway>) => {
    const sdk = gateway.provider.toClaudeSdkConfig({ sessionId: 's1', sessionInstanceId: 'i1' } as never) as {
      instance: { _registeredTools?: Record<string, unknown> };
    };
    return Object.keys(sdk.instance._registeredTools ?? {});
  };

  const toolsWithout = extractToolNames(withoutMarket);
  const toolsWith = extractToolNames(withMarket);
  assert.equal(toolsWithout.includes('ghost_market_search'), false);
  assert.equal(toolsWithout.includes('ghost_market_install'), false);
  assert.equal(toolsWithout.includes('ghost_market_update'), false);
  assert.equal(toolsWith.includes('ghost_market_search'), true);
  assert.equal(toolsWith.includes('ghost_market_install'), true);
  assert.equal(toolsWith.includes('ghost_market_update'), true);
});

test('randomized property check: CLI parsing and unattended validation agree and never allow unintended auto-confirm', () => {
  const next = createPrng(0x20261223);
  const actions = ['list', 'search', 'install', 'enable', 'disable', 'remove', 'update', ''];
  const tokens = ['cindy-antigravity-acp', 'cc2e5533ee85457dbde37feb1', '--json', '--yes', '--release-id=rel-1',
    '--release-id=rel-2', '--release-id=', '--unknown', '-x', 'extra', '   '];

  for (let trial = 0; trial < 400; trial++) {
    const action = pick(next, actions);
    const argCount = Math.floor(next() * 5);
    const rest: string[] = [];
    for (let i = 0; i < argCount; i++) rest.push(pick(next, tokens));
    const args = action === '' ? rest : [action, ...rest];

    let parsed: ReturnType<typeof parsePluginsCommand> | null = null;
    let parseError: unknown = null;
    try {
      parsed = parsePluginsCommand(args);
    } catch (error) {
      parseError = error;
    }

    let serviceOk = false;
    try {
      assert.equal(parseServiceAction(['plugins', ...args]), 'plugins');
      serviceOk = true;
    } catch {
      serviceOk = false;
    }

    assert.equal(serviceOk, parseError === null, `mismatch for args=${JSON.stringify(args)}`);
    if (parseError !== null) {
      assert.ok(parseError instanceof PluginsCliUsageError);
    } else if (parsed) {
      if (parsed.action === 'install') {
        assert.equal(parsed.yes, rest.includes('--yes'));
        assert.equal(parsed.releaseId !== undefined, rest.some(token => token.startsWith('--release-id=')));
        assert.equal(rest.filter(token => token.startsWith('--release-id=')).length <= 1, true);
      }
      assert.equal(parsed.json, rest.includes('--json'));
    }
  }
});

test('randomized property check: non-boolean confirmed values never bypass install confirmation gate', async t => {
  const fx = await createMarketFixture(t);
  const next = createPrng(0x51a71223);
  const nonTrueValues: readonly unknown[] = [false, undefined, null, 0, 1, 'true', 'yes', '1', {}, [], ['true']];
  const scope = { assertWritable() {} };

  for (let trial = 0; trial < 30; trial++) {
    const confirmed = pick(next, nonTrueValues);
    const result = await fx.market.control({
      action: 'install',
      pluginId: PLUGIN_ID,
      releaseId: RELEASE_ID,
      confirmed,
    }, scope) as { status: string };
    assert.equal(result.status, 'confirmation-required');
    assert.equal(fx.downloadCalls, 0);
  }
});

test('runPluginsCommand formats outputs and maps confirmation-required and transport failures to stable exit codes', async () => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const io = (request: (profile: string, payload: Record<string, unknown>) => Promise<unknown>) => ({
    stdout: (text: string) => stdout.push(text),
    stderr: (text: string) => stderr.push(text),
    request,
  });

  const confirmCode = await runPluginsCommand('/tmp/p', ['install', PLUGIN_ID, '--release-id=' + RELEASE_ID], io(async (_p, payload) => {
    assert.equal(payload.confirmed, false);
    assert.equal(payload.releaseId, RELEASE_ID);
    return {
      status: 'confirmation-required',
      operation: 'install',
      plugin: { pluginId: PLUGIN_ID, releaseId: RELEASE_ID, ghostId: GHOST_ID, name: 'Test', version: '1.0.0' },
      permissions: [{ key: 'node', labelKey: 'node', detail: 'Runs local command' }],
    };
  }));
  assert.equal(confirmCode, 2);
  assert.match(stdout.at(-1) ?? '', /Re-run with --yes/);

  const installedCode = await runPluginsCommand('/tmp/p', ['install', PLUGIN_ID, '--yes', '--json'], io(async (_p, payload) => {
    assert.equal(payload.confirmed, true);
    return { status: 'installed', plugin: { instanceId: GHOST_ID, version: '1.0.0', enabled: true } };
  }));
  assert.equal(installedCode, 0);
  assert.equal(JSON.parse(stdout.at(-1) ?? '{}').status, 'installed');

  const errorCode = await runPluginsCommand('/tmp/p', ['list'], io(async () => {
    throw new Error('connection refused');
  }));
  assert.equal(errorCode, 1);
  assert.match(stderr.at(-1) ?? '', /connection refused/);

  const badArgsCode = await runPluginsCommand('/tmp/p', ['install'], io(async () => assert.fail('must not call request')));
  assert.equal(badArgsCode, 2);
});

test('remoteMarket catalog reads work and control rejects invalid actions or signed-out scope', async t => {
  const fx = await createMarketFixture(t);
  const page = await fx.market.remoteMarket.query!({ query: 'headless', limit: 20, counts: false });
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0]?.pluginId, PLUGIN_ID);

  await assert.rejects(
    fx.market.control({ action: 'unknown-action' }, { assertWritable() {} }),
    error => extractIpcError(error)?.code === 'INVALID_PARAMS',
  );
  fx.setAuthenticated(false);
  await assert.rejects(
    fx.market.control({ action: 'search', query: 'antigravity' }, { assertWritable() {} }),
    error => extractIpcError(error)?.code === 'PRECONDITION_FAILED',
  );
});
