import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { DeviceLinkClient, PROTOCOL_VERSION, REMOTE_AGENT_CHANNEL } from '@cindy/device-link';
import WebSocket from 'ws';
import { createLoopbackCertificate } from '../../../../packages/anthropic-compat-proxy/src/test-loopback-server.js';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { bindNativeProviderAuth } from '../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { createProviderPartyUsageStore } from '../../../desktop/src/main/usage/providerPartyUsageStore.js';
import { requestHostStop } from '../control.mjs';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  awaitCondition, connectRealHostClient, dedicatedHostProfile, launchUnsupervisedRealHost, waitForRuntimeState,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

const OWNER = 'owner-token-limit-owner';
const HERE = 'this-computer';
const LAPTOP = 'laptop';
const PROVIDER = 'anthropic';
const MODEL = 'claude-sonnet-4-6';
const TURN_TOKENS = 60;

const standInClaude = (log: string) => `#!${process.execPath}
const args = process.argv.slice(2);
const uuid = () => require('node:crypto').randomUUID();
const send = message => process.stdout.write(JSON.stringify(message) + '\\n');
const option = name => args.includes(name) ? args[args.indexOf(name) + 1] : null;
if (args.includes('status')) send({ loggedIn: true, authMethod: 'claude.ai', email: 'stand-in@example.com', subscriptionType: 'max' });
else if (args.includes('--version')) process.stdout.write('2.1.0 (Claude Code)\\n');
else if (args.includes('stream-json')) {
  const base = { session_id: option('--resume') ?? option('--session-id') ?? uuid(), uuid: uuid() };
  const usage = { input_tokens: ${TURN_TOKENS - 10}, output_tokens: 10 };
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const message = JSON.parse(line);
    if (message.type === 'control_request') send({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id,
      response: message.request.subtype === 'get_usage'
        ? { subscription_type: 'max', rate_limits: { five_hour: { utilization: 10, resets_at: new Date(Date.now() + 3_600_000).toISOString() } } }
        : { commands: [], models: [], agents: [], output_style: 'default', available_output_styles: [] } } });
    if (message.type !== 'user') return;
    require('node:fs').appendFileSync(${JSON.stringify(log)}, 'answered\\n');
    send({ type: 'system', subtype: 'init', ...base, cwd: process.cwd(), tools: [], mcp_servers: [], model: '${MODEL}', permissionMode: 'default',
      slash_commands: [], apiKeySource: 'none', output_style: 'default', skills: [], plugins: [], claude_code_version: '2.1.0' });
    send({ type: 'assistant', ...base, parent_tool_use_id: null, message: { id: 'msg-' + Date.now(), type: 'message', role: 'assistant', model: '${MODEL}',
      content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn', stop_sequence: null, usage } });
    send({ type: 'result', ...base, subtype: 'success', is_error: false, result: 'ok', duration_ms: 1, duration_api_ms: 1, num_turns: 1,
      stop_reason: 'end_turn', total_cost_usd: 0, usage, permission_denials: [], modelUsage: { '${MODEL}': { inputTokens: usage.input_tokens,
        outputTokens: usage.output_tokens, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, webSearchRequests: 0, costUSD: 0, contextWindow: 200000 } } });
  }).on('close', () => process.exit(0));
}
`;

const options = { timeout: 300_000, skip: process.platform === 'win32' ? 'the stand-in engine is a POSIX executable script' : false } as const;

test('the real Host counts what another computer and its own tasks use, and refuses the other computer once the 30-day cap is used up', options, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-owner-cap-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = dedicatedHostProfile(root, 'app-data');
  const [project, endpoints] = ['project', 'endpoints'].map(name => path.join(root, name)) as [string, string];
  for (const dir of [profile, project, endpoints]) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profile, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }), { mode: 0o600 });
  fs.writeFileSync(path.join(profile, 'device-link-settings.json'), JSON.stringify({ remoteControlEnabled: true }), { mode: 0o600 });
  configureAppDataDir(path.join(root, 'app-data'));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', OWNER, true);
  t.after(() => commitVolatileAppSession('signed-out', null, true));
  bindNativeProviderAuth(PROVIDER, { sharedSystem: true });
  fs.mkdirSync(ownerScopedUserDataPath(), { recursive: true, mode: 0o700 });
  const settings = (file: string, value: object) => fs.writeFileSync(ownerScopedUserDataPath(file), JSON.stringify(value), { mode: 0o600 });
  settings('model-disable-prefs.json', { disabledProviders: { xd: true } });
  settings('remote-provider-access-prefs.json', { allowedProviders: { [PROVIDER]: true } });
  settings('remote-model-access.json', { providers: { [PROVIDER]: { members: {},
    ownerTokenLimit: { basis: 'member-input-output-30d', enabled: true, maxTokens: 2 * TURN_TOKENS } } } });

  const relay = await startClassicDeviceLinkRelay({ devices: [HERE, LAPTOP] } as never);
  t.after(() => relay.close());
  const { key, cert } = await createLoopbackCertificate(['localhost']);
  const ca = path.join(root, 'relay-ca.pem');
  fs.writeFileSync(ca, cert);
  const front = tls.createServer({ key, cert }, socket => {
    const inner = net.connect(Number(new URL(relay.url).port), '127.0.0.1');
    for (const end of [socket, inner]) end.on('error', () => { socket.destroy(); inner.destroy(); });
    socket.pipe(inner).pipe(socket);
  });
  front.listen(0, 'localhost');
  await once(front, 'listening');
  t.after(() => new Promise(resolve => front.close(resolve)));
  fs.writeFileSync(path.join(endpoints, 'endpoint.global.json'), JSON.stringify({ authApiBaseUrl: 'https://fixture.invalid',
    modelAccessApiBaseUrl: 'https://fixture.invalid', deviceLinkApiBaseUrl: `https://localhost:${(front.address() as AddressInfo).port}` }));

  const answers = path.join(root, 'answers.log'), engine = path.join(root, 'claude');
  fs.writeFileSync(engine, standInClaude(answers), { mode: 0o755 });
  fs.writeFileSync(path.join(root, 'rg'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const answered = () => fs.existsSync(answers) ? fs.readFileSync(answers, 'utf8').trim().split('\n').length : 0;
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const host = await launchUnsupervisedRealHost({
    t, profileDir: profile, windowSpki: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    preload: [fileURLToPath(new URL('../test-support/provider-group-real-host-loader.ts', import.meta.url))],
    env: { CINDY_TEST_CLAUDE_BINARY: engine, CINDY_TEST_CLAUDE_MODEL: MODEL, CINDY_TEST_SEARCH_DIR: root, CINDY_TEST_SIGNED_IN_OWNER: OWNER,
      CINDY_TEST_ACCESS_TOKEN: `synthetic-${HERE}`, XDT_DEVICE_ID_OVERRIDE: HERE, CINDY_HOST_ENDPOINT_DIR: endpoints, NODE_EXTRA_CA_CERTS: ca },
  });
  const waitUntil = async (reached: () => boolean) => assert.ok(await awaitCondition(reached, 60_000), host.getLogs());
  await waitForRuntimeState(profile, host.endpoint.instanceId!, ['ready'], 150_000);
  await waitUntil(() => relay.sockets.has(HERE));

  const laptop = new DeviceLinkClient({
    getWsUrl: () => relay.url, getToken: async () => `synthetic-${LAPTOP}`,
    getHello: () => ({ deviceName: LAPTOP, platform: 'darwin', appVersion: 'test', remoteControlEnabled: false, busy: false }),
    createWebSocket: (address, headers) => new WebSocket(address, { headers }),
  });
  t.after(() => laptop.stop());
  laptop.start();
  await waitUntil(() => laptop.getStatus() === 'online');
  await laptop.openLink(HERE, { controllerName: LAPTOP, protocolVersion: PROTOCOL_VERSION, appVersion: 'test' });
  const ask = (request: object) => laptop.invoke(HERE, { channel: REMOTE_AGENT_CHANNEL, args: [request] }) as Promise<{ ok: boolean; result?: never; error?: { message: string } }>;

  const open = async (sessionId: string) => {
    const runId = randomUUID();
    const reply = await ask({ op: 'open', runId, agentKind: 'claude-code', payload: { json: {
      sessionId, virtualWorkspace: true, workspace: { workingDir: project, platform: process.platform },
      options: { providerId: PROVIDER, model: MODEL, permissionMode: 'ask', workingDir: project },
    } } });
    let cursor = 0, text = '';
    const events: Array<Record<string, unknown>> = [];
    const next = async (match: (event: Record<string, unknown>) => boolean) => {
      const deadline = Date.now() + 60_000;
      while (!events.some(match)) {
        assert.ok(Date.now() < deadline, `${JSON.stringify(events)}\n${host.getLogs()}`);
        const polled = await ask({ op: 'poll', runs: [{ runId, cursor }], waitMs: 200 });
        assert.equal(polled.ok, true, JSON.stringify(polled));
        const run = (polled.result as unknown as { runs: Array<{ cursor: number; data?: string }> }).runs[0];
        if (!run) continue;
        cursor = run.cursor;
        text += run.data ? Buffer.from(run.data, 'base64').toString('utf8') : '';
        const lines = text.split('\n');
        text = lines.pop() ?? '';
        events.push(...lines.filter(Boolean).map(line => JSON.parse(line)));
      }
      return events.find(match)!;
    };
    return { runId, reply, next };
  };
  const used = () => {
    const { local, devices } = createProviderPartyUsageStore(ownerScopedUserDataPath('provider-usage-by-party.json')).query(PROVIDER, 'all');
    const tokens = (party: typeof local) => party?.models.reduce((sum, model) => sum + model.inputTokens + model.outputTokens, 0) ?? 0;
    return { here: tokens(local), others: devices.map(party => [party.deviceId, tokens(party)]) };
  };

  const first = await open('first-remote-task');
  assert.equal(first.reply.ok, true, `${JSON.stringify(first.reply)}\n${host.getLogs()}`);
  await first.next(event => event.t === 'started');
  assert.equal((await ask({ op: 'call', runId: first.runId, callId: randomUUID(), method: 'send', payload: { json: [{ content: 'hello', attachments: [] }] } })).ok, true);
  await waitUntil(() => used().others.length === 1);
  assert.deepEqual(used(), { here: 0, others: [[LAPTOP, TURN_TOKENS]] });

  const window = await connectRealHostClient({ t, profileDir: profile, baseUrl: host.endpoint.baseUrl!, instanceId: host.endpoint.instanceId!, privateKey,
    owner: { dataOwnerId: OWNER, ownerGeneration: 1 }, pickDialog: async () => ({ canceled: true, filePaths: [] }) });
  const sessionId = randomUUID();
  const created = await window.invoke('maker:create-session', [{ id: sessionId, agentKind: 'claude-code', model: MODEL, workingDir: project,
    providerId: PROVIDER, permissionMode: 'default', deferRuntimeStart: true }]);
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const queued = await fetch(`${host.endpoint.baseUrl}/api/input/enqueue`, {
    method: 'POST', headers: { authorization: `Bearer ${window.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId, item: { clientId: randomUUID(), text: 'hello' } }),
  });
  assert.equal(queued.status, 200, await queued.text());
  await waitUntil(() => used().here > 0);
  assert.deepEqual(used(), { here: TURN_TOKENS, others: [[LAPTOP, TURN_TOKENS]] });
  assert.equal(answered(), 2);

  const refused = await open('second-remote-task');
  assert.equal(refused.reply.ok, false, JSON.stringify(refused.reply));
  assert.match(refused.reply.error!.message, /REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED/);
  const callId = randomUUID();
  assert.equal((await ask({ op: 'call', runId: first.runId, callId, method: 'send', payload: { json: [{ content: 'again', attachments: [] }] } })).ok, true);
  const further = await first.next(event => event.t === 'result' && event.callId === callId);
  assert.equal(further.ok, false, JSON.stringify(further));
  assert.match(JSON.stringify(further.error), /REMOTE_AGENT_OWNER_TOKEN_LIMIT_PAUSED/);
  assert.equal(answered(), 2);

  await window.close();
  laptop.stop();
  await requestHostStop(profile);
  assert.deepEqual(await host.exited, [0, null], host.getLogs());
  assert.deepEqual(used(), { here: TURN_TOKENS, others: [[LAPTOP, TURN_TOKENS]] });
});
