import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { requestHostProviders } from './control.mjs';
import { describeProvidersRequestFailure, formatContextWindow, runProvidersCommand } from './providers-cli.ts';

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

async function run(args: string[], request: (profile: string) => Promise<unknown> = async () => RESPONSE) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const profiles: string[] = [];
  const exitCode = await runProvidersCommand('/profile', args, {
    stdout: text => stdout.push(text),
    stderr: text => stderr.push(text),
    request: profile => { profiles.push(profile); return request(profile); },
  });
  return { exitCode, stdout: stdout.join('\n'), stderr: stderr.join('\n'), profiles };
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
  for (const args of [['bogus'], ['list', '--verbose'], ['list', 'extra'], ['show'], ['show', 'a', 'b'], ['show', 'a', '--all']]) {
    const result = await run(args, async () => { throw new Error('should not be called'); });
    assert.equal(result.exitCode, 2, args.join(' '));
    assert.equal(result.profiles.length, 0);
    assert.match(result.stderr, /cindy-host help providers/);
  }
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
