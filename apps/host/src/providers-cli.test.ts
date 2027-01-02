import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { requestHostProviders } from './control.mjs';
import { createEventHub } from './events.mjs';
import { createHostIpcRoute } from './ipc-route.mjs';
import { createHostServer } from './server.mjs';
import {
  PROVIDER_REMOTE_ACCESS_SET_CHANNEL, describeProvidersRequestFailure, formatContextWindow, runProvidersCommand,
} from './providers-cli.ts';

const model = (id: string, name: string, contextWindow: number, extra: Record<string, unknown> = {}) =>
  ({ id, name, contextWindow, efforts: [], defaultEffort: null, ...extra });

const RESPONSE = {
  providerOrder: ['openrouter', 'anthropic'],
  providers: [
    {
      id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true, agents: ['claude-code', 'pi'],
      auth: { method: 'apiKey' }, remoteInvocationEnabled: true, remoteModelIds: ['claude-opus-5-5'],
      models: {
        'claude-code': [model('claude-opus-5-5', 'Claude Opus 5.5', 1_000_000), model('claude-haiku-5-5', 'Claude Haiku 5.5', 200_000)],
        pi: [model('claude-opus-5-5', 'Claude Opus 5.5', 1_000_000), model('claude-sonnet-5-5', 'Claude Sonnet 5.5', 400_000, { disabled: true })],
      },
      imageModels: [{ id: 'img-1', name: 'Image 1' }],
    },
    {
      id: 'openrouter', name: 'OpenRouter', source: 'user', connected: true, agents: ['pi'], auth: { method: 'apiKey' },
      subscriptionAccount: { source: 'oauth', reconnectRequired: true },
      models: { pi: [model('or/a', 'A', 128_000)] },
    },
    { id: 'gemini', name: 'Gemini', source: 'builtin', connected: false, agents: ['pi'], auth: { method: 'apiKey' }, models: {} },
    { id: 'kimi', name: 'Kimi', source: 'builtin', connected: true, suspended: true, agents: ['pi'], auth: { method: 'oauth' }, models: {} },
    { id: 'secret-hidden', name: 'Hidden', source: 'builtin', connected: true, hidden: true, agents: [], auth: { method: 'none' }, models: {} },
    { id: 'gone', name: 'Gone', source: 'user', connected: true, removed: true, agents: [], auth: { method: 'apiKey' }, models: {} },
  ],
};
const POOL_MEMBER = {
  id: 'claude-pool-member', name: 'Claude account 2', source: 'builtin', connected: true, subscriptionPoolAlias: true,
  agents: ['claude-code'], auth: { method: 'oauth' }, models: {},
};

type RemoteCallsSetter = (profile: string, providerId: string, enabled: boolean) => Promise<unknown>;

async function run(args: string[], request: (profile: string) => Promise<unknown> = async () => RESPONSE,
  setRemoteCalls: RemoteCallsSetter = async (_profile, _id, enabled) => ({ ok: true, enabled })) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const profiles: string[] = [];
  const changes: [string, string, boolean][] = [];
  const exitCode = await runProvidersCommand('/profile', args, {
    stdout: text => stdout.push(text),
    stderr: text => stderr.push(text),
    request: profile => { profiles.push(profile); return request(profile); },
    openSession: async profile => ({
      request: async (pathname: string) => { assert.equal(pathname, '/api/providers'); profiles.push(profile); return request(profile); },
      invoke: async (channel: string, callArgs: readonly unknown[]) => {
        assert.equal(channel, PROVIDER_REMOTE_ACCESS_SET_CHANNEL);
        const { providerId, enabled } = callArgs[0] as { providerId: string; enabled: boolean };
        changes.push([profile, providerId, enabled]);
        return setRemoteCalls(profile, providerId, enabled);
      },
    }),
  });
  return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n'), profiles, changes };
}

test('list shows connected and turned-off providers in the saved order and counts the rest', async () => {
  const result = await run(['list']);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.profiles, ['/profile']);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, [
    'ID          NAME        STATUS            MODELS  REMOTE CALLS',
    'openrouter  OpenRouter  reconnect needed       1  off',
    'anthropic   Anthropic   connected              3  on',
    'kimi        Kimi        turned off             0  off',
    '',
    '2 more not shown. Use --all to list every provider.',
  ].join('\n'));
});

test('list --all includes unconnected and hidden providers but never removed ones', async () => {
  const result = await run(['list', '--all']);
  assert.equal(result.exitCode, 0);
  const ids = result.stdout.split('\n').slice(1).map(line => line.split(/\s+/)[0]);
  assert.deepEqual(ids, ['openrouter', 'anthropic', 'gemini', 'kimi', 'secret-hidden']);
  assert.doesNotMatch(result.stdout, /more not shown/);
});

test('list --json prints a stable projection instead of the raw provider views', async () => {
  const result = await run(['list', '--json']);
  assert.equal(result.exitCode, 0);
  const parsed = JSON.parse(result.stdout);
  assert.deepEqual(parsed.providers[1], {
    id: 'anthropic', name: 'Anthropic', source: 'builtin', status: 'connected',
    engines: ['claude-code', 'pi'], modelCount: 3, remoteCalls: true,
  });
  assert.equal(JSON.stringify(parsed).includes('oauth'), false);
});

test('show merges models across engines and marks turned-off models', async () => {
  const result = await run(['show', 'anthropic']);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, [
    'Anthropic (anthropic)',
    '  Status:        connected',
    '  Source:        built-in',
    '  Sign-in:       API key',
    '  Engines:       Claude Code, Pi',
    '  Remote calls:  on (1 model)',
    '',
    'Models (3)',
    '  ID                 NAME                            ENGINES          CONTEXT',
    '  claude-opus-5-5    Claude Opus 5.5                 Claude Code, Pi       1M',
    '  claude-haiku-5-5   Claude Haiku 5.5                Claude Code         200K',
    '  claude-sonnet-5-5  Claude Sonnet 5.5 (turned off)  Pi                  400K',
    'Image models: img-1',
  ].join('\n'));
});

test('show accepts a differently cased id and supports --json', async () => {
  const result = await run(['show', 'OpenRouter', '--json']);
  assert.equal(result.exitCode, 0);
  const detail = JSON.parse(result.stdout);
  assert.equal(detail.id, 'openrouter');
  assert.equal(detail.status, 'reconnect-needed');
  assert.equal(detail.signIn, 'apiKey');
  assert.deepEqual(detail.models, [{ id: 'or/a', name: 'A', engines: ['pi'], contextWindow: 128000, disabled: false }]);
});

const everyEngine = (rows: () => unknown[]) =>
  ({ 'claude-code': rows(), codex: rows(), pi: rows() });

const CONTEXT_LIMIT_RESPONSE = {
  providers: [{
    id: 'xd', name: 'Cindy AI', source: 'builtin', connected: true, agents: ['claude-code', 'codex', 'pi'], auth: { method: 'managed' },
    models: everyEngine(() => [
      model('deepseek/deepseek-flash', 'DeepSeek Flash', 1_000_000, { contextWindowOverride: 200_000 }),
      model('deepseek/deepseek-pro', 'DeepSeek Pro', 1_000_000),
    ]),
  }],
};

const CONTEXT_LIMIT_TABLE = [
  'Cindy AI (xd)',
  '  Status:        connected',
  '  Source:        built-in',
  '  Sign-in:       managed by Cindy',
  '  Engines:       Claude Code, Codex, Pi',
  '  Remote calls:  off',
  '',
  'Models (2)',
  '  ID                       NAME            ENGINES                 CONTEXT',
  '  deepseek/deepseek-flash  DeepSeek Flash  Claude Code, Codex, Pi     200K',
  '  deepseek/deepseek-pro    DeepSeek Pro    Claude Code, Codex, Pi       1M',
].join('\n');

test('show reports the context limit the user set instead of the catalog window', async () => {
  const table = await run(['show', 'xd'], async () => CONTEXT_LIMIT_RESPONSE);
  assert.equal(table.exitCode, 0);
  assert.equal(table.stderr, '');
  assert.equal(table.stdout, CONTEXT_LIMIT_TABLE);

  const json = await run(['show', 'xd', '--json'], async () => CONTEXT_LIMIT_RESPONSE);
  assert.equal(json.exitCode, 0);
  assert.deepEqual(JSON.parse(json.stdout).models, [
    { id: 'deepseek/deepseek-flash', name: 'DeepSeek Flash', engines: ['claude-code', 'codex', 'pi'], contextWindow: 200000, disabled: false },
    { id: 'deepseek/deepseek-pro', name: 'DeepSeek Pro', engines: ['claude-code', 'codex', 'pi'], contextWindow: 1000000, disabled: false },
  ]);
});

test('show merges per-engine context limits by the largest window in effect', async () => {
  const limited = (id: string, contextWindow: number, limit?: number) =>
    model(id, id, contextWindow, limit === undefined ? {} : { contextWindowOverride: limit });
  const response = {
    providers: [{
      id: 'custom', name: 'Custom', source: 'user', connected: true, agents: ['claude-code', 'codex', 'pi'], auth: { method: 'apiKey' },
      models: {
        'claude-code': [limited('one-engine', 1_000_000), limited('two-limits', 1_000_000, 300_000), limited('raised', 200_000, 1_000_000)],
        codex: [limited('one-engine', 1_000_000), limited('two-limits', 1_000_000, 250_000), limited('raised', 200_000, 1_000_000)],
        pi: [
          limited('one-engine', 1_000_000, 200_000), limited('two-limits', 1_000_000, 250_000), limited('raised', 200_000, 1_000_000),
          limited('unknown', 0, 64_000),
        ],
      },
    }],
  };
  const result = await run(['show', 'custom', '--json'], async () => response);
  assert.equal(result.exitCode, 0);
  const windows = Object.fromEntries((JSON.parse(result.stdout).models as { id: string; contextWindow: number | null }[])
    .map(entry => [entry.id, entry.contextWindow]));
  assert.deepEqual(windows, { 'one-engine': 1000000, 'two-limits': 300000, raised: 1000000, unknown: 64000 });
});

test('show keeps the catalog window when the context limit is not a usable number', async () => {
  const unusable: [string, unknown][] = [
    ['zero', 0], ['negative', -200_000], ['text', '200000'], ['nothing', null], ['nan', Number.NaN], ['endless', Number.POSITIVE_INFINITY],
  ];
  const response = {
    providers: [{
      id: 'custom', name: 'Custom', source: 'user', connected: true, agents: ['pi'], auth: { method: 'apiKey' },
      models: {
        pi: [
          ...unusable.map(([id, contextWindowOverride]) => model(id, id, 128_000, { contextWindowOverride })),
          model('no-window', 'no-window', 0, { contextWindowOverride: 0 }),
        ],
      },
    }],
  };
  const result = await run(['show', 'custom', '--json'], async () => response);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout).models, [
    ...unusable.map(([id]) => ({ id, name: id, engines: ['pi'], contextWindow: 128000, disabled: false })),
    { id: 'no-window', name: 'no-window', engines: ['pi'], contextWindow: null, disabled: false },
  ]);
});

test('show skips malformed model rows without failing', async () => {
  const response = {
    providers: [{
      id: 'custom', name: 'Custom', source: 'user', connected: true, agents: ['codex', 'pi'], auth: { method: 'apiKey' },
      models: {
        codex: { broken: true },
        pi: [null, 'row', { name: 'No ID', contextWindow: 1, contextWindowOverride: 2 }, model('kept', 'Kept', 128_000, { contextWindowOverride: 64_000 })],
      },
    }],
  };
  const result = await run(['show', 'custom', '--json'], async () => response);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(JSON.parse(result.stdout).models, [{ id: 'kept', name: 'Kept', engines: ['pi'], contextWindow: 64000, disabled: false }]);
});

test('show reports an unknown provider with exit code 1', async () => {
  const result = await run(['show', 'nope']);
  assert.equal(result.exitCode, 1);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, "No provider with ID 'nope'. Run 'cindy-host providers list --all' to see provider IDs.");
});

test('rejects bad actions, flags and arguments with exit code 2 before contacting the Host', async () => {
  for (const args of [
    ['bogus'], ['list', '--verbose'], ['list', 'extra'], ['show'], ['show', 'a', 'b'], ['show', 'a', '--all'],
    ['remote'], ['remote', 'anthropic'], ['remote', 'anthropic', 'maybe'], ['remote', 'anthropic', 'on', 'extra'],
    ['remote', 'anthropic', 'on', '--all'], ['constructor'],
  ]) {
    const result = await run(args, async () => { throw new Error('should not be called'); });
    assert.equal(result.exitCode, 2, args.join(' '));
    assert.equal(result.profiles.length, 0);
    assert.equal(result.changes.length, 0);
    assert.match(result.stderr, /cindy-host help providers/);
  }
});

test('remote on saves the switch under the provider id the Host uses and explains what it allows', async () => {
  const result = await run(['remote', 'ANTHROPIC', 'on']);
  assert.equal(result.exitCode, 0);
  assert.deepEqual(result.changes, [['/profile', 'anthropic', true]]);
  assert.equal(result.stderr, '');
  assert.equal(result.stdout, [
    'Remote calls are now on for Anthropic (anthropic). Your other computers signed in to this account can run tasks with it.',
    "Other computers also need remote access to this one. Check it with 'cindy-host remote status'.",
  ].join('\n'));
});

test('remote off and --json report the state the Host saved', async () => {
  const off = await run(['remote', 'anthropic', 'off']);
  assert.equal(off.exitCode, 0);
  assert.deepEqual(off.changes, [['/profile', 'anthropic', false]]);
  assert.equal(off.stdout, 'Remote calls are now off for Anthropic (anthropic). Your other computers can no longer start tasks with it.');
  const json = await run(['remote', 'openrouter', 'on', '--json']);
  assert.equal(json.exitCode, 0);
  assert.deepEqual(JSON.parse(json.stdout), { id: 'openrouter', name: 'OpenRouter', remoteCalls: true });
});

test('remote on warns when the provider cannot serve other computers yet', async () => {
  const unconnected = await run(['remote', 'gemini', 'on']);
  assert.equal(unconnected.exitCode, 0);
  assert.match(unconnected.stdout, /^Note: this provider is not connected, so other computers cannot use it until that is fixed\.$/m);
  const engineless = await run(['remote', 'secret-hidden', 'on']);
  assert.equal(engineless.exitCode, 0);
  assert.match(engineless.stdout, /^Note: this provider has no engine that can run tasks, so other computers cannot use it\.$/m);
});

test('remote refuses unknown providers and account-pool members without changing anything', async () => {
  const unknown = await run(['remote', 'nope', 'on']);
  assert.equal(unknown.exitCode, 1);
  assert.deepEqual(unknown.changes, []);
  assert.equal(unknown.stderr, "No provider with ID 'nope'. Run 'cindy-host providers list --all' to see provider IDs.");
  const pooled = await run(['remote', 'claude-pool-member', 'on'],
    async () => ({ ...RESPONSE, providers: [...RESPONSE.providers, POOL_MEMBER] }));
  assert.equal(pooled.exitCode, 1);
  assert.deepEqual(pooled.changes, []);
  assert.equal(pooled.stderr,
    'Claude account 2 (claude-pool-member) is part of an account pool. Change remote calls on the pool provider instead.');
});

test('remote maps Host refusals to actionable messages', async () => {
  const cases: [string, string][] = [
    ['Host control request failed (409): owner_scope_changed', 'The Host account or process changed during the request. Run the command again.'],
    ['Host control request failed (409): host_instance_changed', 'The Host account or process changed during the request. Run the command again.'],
    ['Host control request failed (409): contract_mismatch', 'The running Cindy Host is a different version from this command. Restart the Host and try again.'],
    ['Host control request failed (501): channel_unsupported', 'The running Cindy Host is a different version from this command. Restart the Host and try again.'],
    ['Host control request failed (412): PRECONDITION_FAILED', 'Cindy Host could not change remote calls (HTTP 412, PRECONDITION_FAILED).'],
  ];
  for (const [failure, message] of cases) {
    const result = await run(['remote', 'anthropic', 'on'], async () => RESPONSE, async () => { throw new Error(failure); });
    assert.equal(result.exitCode, 1, failure);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, message);
  }
});

interface RealHostInput {
  readonly authGeneration: number;
  readonly routeGeneration: number;
  readonly unsupported?: boolean;
  readonly signedOut?: boolean | 'desktop-held';
  readonly switchAccountWhileListing?: boolean;
  readonly otherContract?: boolean;
}

async function startRealHost(t: test.TestContext, input: RealHostInput) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-remote-calls-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const entry = findHostIpcEntry(PROVIDER_REMOTE_ACCESS_SET_CHANNEL);
  assert.ok(entry);
  const saved: (readonly unknown[])[] = [];
  const owner = { id: 'owner-1', auth: input.authGeneration, route: input.routeGeneration };
  const route = createHostIpcRoute({
    instanceId: 'host-1', entries: [input.otherContract ? { ...entry, contractVersion: entry.contractVersion + 1 } : entry],
    assertWritable() {},
    readOwnerStamp: () => ({ dataOwnerId: owner.id, ownerGeneration: owner.route }),
    ...(input.unsupported ? { bindings: {}, unsupported: [PROVIDER_REMOTE_ACCESS_SET_CHANNEL] } : {
      bindings: { [PROVIDER_REMOTE_ACCESS_SET_CHANNEL]: async (args: readonly unknown[]) => {
        saved.push(args);
        return { ok: true, enabled: (args[0] as { enabled: boolean }).enabled };
      } },
    }),
  });
  const server = createHostServer({
    instanceId: 'host-1', token: 'token-1', ipcRoute: route, events: createEventHub(), isOwnerReady: () => true,
    providers: async () => {
      if (input.switchAccountWhileListing) Object.assign(owner, { id: 'owner-2', auth: owner.auth + 1, route: owner.route + 1 });
      return RESPONSE;
    },
    getAuthState: async () => (input.signedOut ? {
      canEnterApp: false,
      ...(input.signedOut === 'desktop-held' ? { hostUnavailable: { reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP' } } : {}),
    }
      : { canEnterApp: true, dataOwnerId: owner.id, ownerGeneration: owner.auth }),
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  fs.writeFileSync(path.join(profile, 'host-endpoint.json'),
    JSON.stringify({ pid: process.pid, baseUrl: `http://127.0.0.1:${address.port}`, instanceId: 'host-1' }));
  fs.writeFileSync(path.join(profile, 'host-api-token'), 'token-1\n');
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exec = (args: string[]) => runProvidersCommand(profile, args, { stdout: line => stdout.push(line), stderr: line => stderr.push(line) });
  return { saved, stdout, stderr, exec };
}

test('remote reaches the Host settings channel through the real local route with the current account stamp', async (t) => {
  const host = await startRealHost(t, { authGeneration: 3, routeGeneration: 3 });
  assert.equal(await host.exec(['remote', 'anthropic', 'on']), 0);
  assert.deepEqual(host.saved, [[{ providerId: 'anthropic', enabled: true }]]);
  assert.deepEqual(host.stderr, []);
  assert.match(host.stdout.join('\n'), /^Remote calls are now on for Anthropic \(anthropic\)\./);
});

test('remote changes nothing when the Host account changed or the Host does not offer the switch', async (t) => {
  const moved = await startRealHost(t, { authGeneration: 3, routeGeneration: 4 });
  assert.equal(await moved.exec(['remote', 'anthropic', 'on']), 1);
  assert.deepEqual(moved.saved, []);
  assert.deepEqual(moved.stderr, ['The Host account or process changed during the request. Run the command again.']);
  const older = await startRealHost(t, { authGeneration: 3, routeGeneration: 3, unsupported: true });
  assert.equal(await older.exec(['remote', 'anthropic', 'off']), 1);
  assert.deepEqual(older.saved, []);
  assert.deepEqual(older.stderr, ['The running Cindy Host is a different version from this command. Restart the Host and try again.']);
  const signedOut = await startRealHost(t, { authGeneration: 3, routeGeneration: 3, signedOut: true });
  assert.equal(await signedOut.exec(['remote', 'anthropic', 'on']), 1);
  assert.deepEqual(signedOut.saved, []);
  assert.deepEqual(signedOut.stderr, ["Cindy Host is not signed in or is still starting. Run 'cindy-host status' to check."]);
  const desktopHeld = await startRealHost(t, { authGeneration: 3, routeGeneration: 3, signedOut: 'desktop-held' });
  assert.equal(await desktopHeld.exec(['remote', 'anthropic', 'on']), 1);
  assert.deepEqual(desktopHeld.saved, []);
  assert.deepEqual(desktopHeld.stderr, ['Cindy Host is busy (the desktop app may be using this profile). Try again shortly.']);
});

test('remote writes for the account it listed providers from, not one the Host switched to meanwhile', async (t) => {
  const host = await startRealHost(t, { authGeneration: 3, routeGeneration: 3, switchAccountWhileListing: true });
  assert.equal(await host.exec(['remote', 'anthropic', 'on']), 1);
  assert.deepEqual(host.saved, []);
  assert.deepEqual(host.stderr, ['The Host account or process changed during the request. Run the command again.']);
});

test('remote changes nothing when the Host offers the switch under a different contract', async (t) => {
  const host = await startRealHost(t, { authGeneration: 3, routeGeneration: 3, otherContract: true });
  assert.equal(await host.exec(['remote', 'anthropic', 'on']), 1);
  assert.deepEqual(host.saved, []);
  assert.deepEqual(host.stderr, ['The running Cindy Host is a different version from this command. Restart the Host and try again.']);
});

test('warns on stderr when the Host returned a partial list', async () => {
  const result = await run(['list'], async () => ({ ...RESPONSE, error: 'MODELS_SYNC_FAILED' }));
  assert.equal(result.exitCode, 0);
  assert.equal(result.stderr, 'Some provider details could not be refreshed; showing the last known list.');
});

test('maps Host failures to actionable messages without echoing raw details', async () => {
  const result = await run(['list'], async () => { throw new Error('Start Cindy Host first using the same data directory'); });
  assert.equal(result.exitCode, 1);
  assert.equal(result.stderr, 'Cindy Host is not running. Start it with cindy-host serve, using the same data directory.');
  assert.equal(describeProvidersRequestFailure(new Error('Host control request failed (409): owner_runtime_unavailable')),
    "Cindy Host is not signed in or is still starting. Run 'cindy-host status' to check.");
  assert.equal(describeProvidersRequestFailure(new Error('Host control request failed (409): HOST_PROFILE_IN_USE_BY_DESKTOP')),
    'Cindy Host is busy (the desktop app may be using this profile). Try again shortly.');
  assert.equal(describeProvidersRequestFailure(new Error('Host control request failed (401): unauthorized')),
    'Cindy Host rejected the request. Restart the Host and try again.');
  assert.equal(describeProvidersRequestFailure(new Error('Host control request failed (500)')),
    'Cindy Host could not list providers (HTTP 500).');
  assert.equal(describeProvidersRequestFailure(new TypeError('fetch failed')),
    "Cannot reach Cindy Host. Run 'cindy-host status' to check that it is running.");
});

test('formats context windows compactly', () => {
  assert.equal(formatContextWindow(null), '-');
  assert.equal(formatContextWindow(512), '512');
  assert.equal(formatContextWindow(128_000), '128K');
  assert.equal(formatContextWindow(1_048_576), '1M');
  assert.equal(formatContextWindow(1_500_000), '1.5M');
});

test('requestHostProviders posts to /api/providers with the local token and instance header', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-providers-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const seen: { method?: string; url?: string; authorization?: string; instance?: string; body?: string }[] = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization,
        instance: request.headers['x-cindy-host-instance'] as string | undefined, body });
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ providers: [] }));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  fs.writeFileSync(path.join(profile, 'host-endpoint.json'),
    JSON.stringify({ pid: process.pid, baseUrl: `http://127.0.0.1:${address.port}`, instanceId: 'instance-1' }));
  fs.writeFileSync(path.join(profile, 'host-api-token'), 'token-1\n');

  assert.deepEqual(await requestHostProviders(profile), { providers: [] });
  assert.deepEqual(seen, [{ method: 'POST', url: '/api/providers', authorization: 'Bearer token-1', instance: 'instance-1', body: '{}' }]);
});

test('providers show reads the context limit from a running Host over its local endpoint', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-providers-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const server = http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(CONTEXT_LIMIT_RESPONSE));
    });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  fs.writeFileSync(path.join(profile, 'host-endpoint.json'),
    JSON.stringify({ pid: process.pid, baseUrl: `http://127.0.0.1:${address.port}`, instanceId: 'instance-1' }));
  fs.writeFileSync(path.join(profile, 'host-api-token'), 'token-1\n');

  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runProvidersCommand(profile, ['show', 'xd'], { stdout: text => stdout.push(text), stderr: text => stderr.push(text) });
  assert.equal(exitCode, 0);
  assert.deepEqual(stderr, []);
  assert.deepEqual(stdout, [CONTEXT_LIMIT_TABLE]);
});

test('requestHostProviders refuses when no Host endpoint is published', async (t) => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-providers-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  await assert.rejects(requestHostProviders(profile), /Start Cindy Host first/);
});

async function runAgainstLoopbackHost(t: { after: (fn: () => void) => void }, server: http.Server, instanceId: string) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-providers-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  fs.writeFileSync(path.join(profile, 'host-endpoint.json'),
    JSON.stringify({ pid: process.pid, baseUrl: `http://127.0.0.1:${address.port}`, instanceId }));
  fs.writeFileSync(path.join(profile, 'host-api-token'), 'fixture-token\n');
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exitCode = await runProvidersCommand(profile, ['list'], {
    stdout: text => stdout.push(text),
    stderr: text => stderr.push(text),
  });
  return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

const BUSY = 'Cindy Host is busy (the desktop app may be using this profile). Try again shortly.';
const NOT_READY = "Cindy Host is not signed in or is still starting. Run 'cindy-host status' to check.";

test('a Host refusing owner requests because the desktop holds the profile reads as busy, other refusals keep their hints', async (t) => {
  const { createHostServer } = await import('./server.mjs');
  const refusal = async (ownerUnavailableReason?: () => Record<string, string> | null) =>
    runAgainstLoopbackHost(t, createHostServer({ token: 'fixture-token', instanceId: 'fixture-host', probe: () => ({}),
      isOwnerReady: () => false, ...(ownerUnavailableReason ? { ownerUnavailableReason } : {}) }), 'fixture-host');
  const desktopHeld = { reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP', message: 'Quit the desktop app, then restart the Host.' };

  assert.deepEqual(await refusal(() => desktopHeld), { exitCode: 1, stdout: '', stderr: BUSY });
  assert.deepEqual(await refusal(), { exitCode: 1, stdout: '', stderr: NOT_READY });
  assert.deepEqual(await refusal(() => null), { exitCode: 1, stdout: '', stderr: NOT_READY });
  assert.deepEqual(await refusal(() => ({ reason: 'HOST_ACCOUNT_MISMATCH' })), { exitCode: 1, stdout: '', stderr: NOT_READY });
});

test('scripted loopback Host answers keep their CLI hints, exit codes and the raw control error text', async (t) => {
  const scripted = (status: number, body: unknown) => http.createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      response.writeHead(status, { 'content-type': 'application/json' });
      response.end(JSON.stringify(body));
    });
  });
  const desktopHeld = { error: 'owner_runtime_unavailable', reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP', message: 'Quit the desktop app.' };

  assert.deepEqual(await runAgainstLoopbackHost(t, scripted(409, desktopHeld), 'instance-1'), { exitCode: 1, stdout: '', stderr: BUSY });
  assert.deepEqual(await runAgainstLoopbackHost(t, scripted(409, { error: 'HOST_PROFILE_IN_USE_BY_DESKTOP' }), 'instance-1'),
    { exitCode: 1, stdout: '', stderr: BUSY });
  assert.deepEqual(await runAgainstLoopbackHost(t, scripted(409, { error: 'owner_runtime_unavailable', reason: 'HOST_RUNTIME_TRANSITIONING' }), 'instance-1'),
    { exitCode: 1, stdout: '', stderr: NOT_READY });
  assert.deepEqual(await runAgainstLoopbackHost(t, scripted(409, { error: 'host_instance_changed' }), 'instance-1'),
    { exitCode: 1, stdout: '', stderr: BUSY });
  assert.deepEqual(await runAgainstLoopbackHost(t, scripted(403, { error: 'PERMISSION_DENIED', reason: 'HOST_PROFILE_IN_USE_BY_DESKTOP' }), 'instance-1'),
    { exitCode: 1, stdout: '', stderr: 'Cindy Host could not list providers (HTTP 403, PERMISSION_DENIED).' });
  assert.deepEqual(await runAgainstLoopbackHost(t, scripted(200, { providers: [] }), 'instance-1'),
    { exitCode: 0, stdout: 'No connected providers.', stderr: '' });

  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-providers-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  const server = scripted(409, desktopHeld);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  fs.writeFileSync(path.join(profile, 'host-endpoint.json'),
    JSON.stringify({ pid: process.pid, baseUrl: `http://127.0.0.1:${address.port}`, instanceId: 'instance-1' }));
  fs.writeFileSync(path.join(profile, 'host-api-token'), 'fixture-token\n');
  await assert.rejects(requestHostProviders(profile), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Host control request failed (409): owner_runtime_unavailable');
    assert.doesNotMatch(error.message, /Quit the desktop app/);
    assert.ok('reason' in error);
    assert.equal(error.reason, 'HOST_PROFILE_IN_USE_BY_DESKTOP');
    return true;
  });
  desktopHeld.reason = 'unrecognized detail';
  await assert.rejects(requestHostProviders(profile), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.equal(error.message, 'Host control request failed (409): owner_runtime_unavailable');
    assert.equal('reason' in error, false);
    return true;
  });
});
