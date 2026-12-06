// Manual Electron E2E (orca-team-architecture 1d, #15299 and #15296).
// Production entry: real Desktop enqueue/queue controls, Codex native Responses
// and real cindy_helper/cindy_orca MCP tools, SQLite history and rewind UI.
// Existing unit coverage cannot observe which native requests actually reach the model.
// Minimum failing input: a busy receiver with two adjacent eligible rows, or one
// independently revoked grant; three rows distinguish interior boundaries.
// This uses a fresh, isolated, loopback-only profile; never the user's live app.
// Run from a terminal in the repo root: pnpm test:e2e:queue-batch
// (optional --case=P1,P2,R1; --engine=claude-code,pi runs P1/R1 for both).
// A macOS PTY keeps the isolated dev child owned.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { collectDesktopWhoamiReport, scanProcessTable } from '../../../scripts/desktop-whoami.mjs';
import { defaultIsolatedUserDataDir } from '../../../scripts/restart-desktop-remote.mjs';

const root = fileURLToPath(new URL('../../..', import.meta.url));
const region = 'cn';
const engines = (process.argv.find(arg => arg.startsWith('--engine='))?.slice(9) ?? 'codex').split(',');
assert.ok(engines.length && new Set(engines).size === engines.length &&
  engines.every(name => ['codex', 'claude-code', 'pi'].includes(name)), 'Unknown or duplicate --engine');
let engine, model, dbEngine, providerId, chosen;
const explicitCases = process.argv.find(arg => arg.startsWith('--case='))?.slice(7).split(',');
function selectEngine(name) {
  engine = name;
  model = engine === 'codex' ? 'queue-batch-fixture-model' : 'claude-sonnet-4-6';
  dbEngine = engine === 'claude-code' ? 'cc' : engine;
  providerId = 'queue-batch-e2e-fixture' + (engine === 'codex' ? '' : '-' + engine);
  chosen = explicitCases ? [...explicitCases] : (engine === 'codex' ? undefined : ['P1', 'R1']);
  if (engines.length > 1 && engine !== 'codex') chosen = chosen.filter(key => ['P1', 'R1'].includes(key));
  if (chosen?.includes('P2') && !chosen.includes('P1')) chosen.unshift('P1');
  assert.ok(!chosen || chosen.every(key => /^(P[12]|N[1-5]|R[1-5])$/.test(key)), 'Unknown --case value');
  assert.ok(engine === 'codex' || chosen.every(key => ['P1', 'R1'].includes(key)), 'Claude/Pi fixture currently covers P1 and R1');
}
selectEngine(engines[0]);
const fakeKey = 'queue-batch-fixture-not-a-credential';
async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function close(server) {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}

async function until(description, read, timeoutMs = 25_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const result = await read();
    if (result) return result;
    await delay(200);
  }
  throw new Error(`Timed out waiting for ${description}`);
}

async function launchDesktop(port, sandbox, evidenceDir) {
  const env = { ...process.env, XDT_CDP_PORT: String(port) };
  // Let the trusted launcher derive the isolated profile from the fresh name.
  delete env.XDT_USER_DATA_DIR;
  delete env.XDT_USER_DATA_DIR_EPOCH;
  delete env.XDT_ISOLATED_NAME;
  delete env.XDT_DEVICE_ID_OVERRIDE;
  delete env.CINDY_HOST_API;
  delete env.XDT_LOGIN_SCENARIO;
  delete env.XDT_DESKTOP_DEV_STARTUP_STATUS_FILE;
  for (const name of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN']) delete env[name];
  env.XDT_DISABLE_MODELS_FETCH = '1';
  // Use the same trusted launcher as restart:desktop:remote. Keep its child
  // alive through a cold build (which can exceed the normal 180s UI budget).
  // The launcher itself runs the dependency/asset checks via desktop dev.
  if (process.platform === 'darwin') assert.ok(process.stdin.isTTY, 'Run in a terminal (TTY) on macOS');
  const args = [path.join(root, 'scripts/restart-desktop-remote.mjs'),
    `--region=${region}`, `--isolated=${sandbox}`, '--isolated-auth', '--mock', '--passive', '--refuse-running'];
  if (process.stdin.isTTY && process.platform === 'darwin') args.push('--reuse-terminal');
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['inherit', 'pipe', 'pipe'] });
  launchChild = child;
  const log = path.join(evidenceDir, 'launch.log');
  let launchError, exited = false;
  child.stdout.on('data', chunk => { void appendFile(log, chunk); });
  child.stderr.on('data', chunk => { void appendFile(log, chunk); });
  child.on('error', error => { launchError = error; });
  child.on('exit', code => { exited = true; if (code !== 0) launchError = new Error('Desktop launch failed; see ' + log); });
  // Same readiness/commit check as the launcher verdict, plus exact named
  // profile, passive mode and CDP PID. Never connect to a different instance.
  const pid = await until('isolated Desktop cold build and readiness', async () => {
    if (launchError) throw launchError;
    const online = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1000) })
      .then(r => r.ok, () => false);
    if (!online) {
      if (exited && process.stdin.isTTY) throw new Error('Desktop exited before readiness');
      return null;
    }
    const report = collectDesktopWhoamiReport({ rootDir: root, userDataDir: profile });
    const instance = report.instances.find(row => row.ready && row.commitVerified &&
      row.commit === report.expected.commit && row.userDataDir === profile &&
      row.isolationIntent && row.passive);
    return report.match && instance ? instance.pid : null;
  }, 600_000);
  await appendFile(log, `VERIFIED_ISOLATED_DESKTOP pid=${pid} sandbox=${sandbox}\n`);
  return pid;
}

async function profileInfo(profile) {
  try {
    return await lstat(profile);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function removeSandbox(profile) {
  const info = await profileInfo(profile);
  if (!info) return;
  assert.ok(info.isDirectory() && !info.isSymbolicLink(), 'Refusing to remove a redirected sandbox');
  await until('the test Desktop to release its profile', () => {
    const { processes, error } = scanProcessTable();
    if (error) throw new Error(`Cannot verify that the sandbox is unused: ${error.message}`);
    return !processes.some(process => process.command.includes(profile));
  }, 60_000);
  await rm(profile, { recursive: true, force: true });
}

async function verifyCdp(pid, port) {
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 15_000 });
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
    const browsers = processInfo.filter(process => process.type === 'browser');
    assert.equal(browsers.length, 1);
    assert.equal(browsers[0].id, pid, 'CDP connected to a different Electron instance');
    return { browser, cdp };
  } catch (error) {
    await cdp.detach();
    await browser.close();
    throw error;
  }
}


const plans = new Map();
const requests = [];
const outcomes = [];
const observations = [];
const pending = new Map();
let fixtureError;
let sequence = 0;
const evidenceRoot = path.join(homedir(), '.cache', 'cindy-dev', 'queue-batch-e2e');
await mkdir(evidenceRoot, { recursive: true, mode: 0o700 });
const evidenceDir = await mkdtemp(path.join(evidenceRoot, 'run-'));
const sandbox = 'queue-batch-e2e-' + randomUUID().slice(0, 8);
const profile = defaultIsolatedUserDataDir(sandbox, region);
const workdir = path.join(evidenceDir, 'project');
const deferred = () => {
  let resolve;
  const promise = new Promise(r => { resolve = r; });
  return { promise, resolve };
};
const textOf = content => typeof content === 'string' ? content : Array.isArray(content)
  ? content.map(block => block.text ?? '').join('\n') : JSON.stringify(content ?? '');
const marker = (scenario, name) => `QB_${engine === 'codex' ? '' : engine === 'claude-code' ? 'CC' : 'PI'}${scenario}_${name}`;
const tool = (server, name, args) => ({ server, name, args });
const handoff = (target, message) => tool('cindy_helper', 'call_tool', {
  name: 'send_to_session', args: { target_session_id: target, message },
});
const workerSend = (target, message) => tool('cindy_orca', 'send_to_worker', {
  target_session_id: target, message, delivery: 'queue',
});
const answer = text => ({ answer: text });
function plan(key, steps) {
  assert.ok(!plans.has(key), 'duplicate fixture plan');
  if (engine !== 'codex') {
    // Anthropic tool_use supports a single scripted call per response, so the
    // native harness executes them in order. Pi first discloses the real MCP
    // gateway schema via its production tool discovery.
    const seen = new Set();
    steps = steps.flatMap(step => step.calls ? step.calls.flatMap(call => {
      const scope = call.server + ':' + call.name;
      const result = [];
      if (!seen.has(scope)) {
        if (engine === 'pi') result.push({ discover: call });
        else if (call.server === 'cindy_helper' && call.name === 'call_tool') {
          result.push({ calls: [tool('cindy_helper', 'list_tools', { name: 'send_to_session' })] });
        }
      }
      seen.add(scope);
      result.push({ calls: [call] });
      return result;
    }) : [step]);
  }
  plans.set(key, { steps, count: 0 });
  return key;
}
const gate = name => ({ hold: name });
function release(name, action = answer('QB_READY_' + name)) {
  const deferred = pending.get(name);
  assert.ok(deferred, 'not held: ' + name);
  pending.delete(name);
  deferred.resolve(action);
}
function outputItem(action, n, body) {
  if (engine !== 'codex') {
    if (action.discover) return { type: 'tool_use', id: 'toolu_' + n, name: 'cindy_mcp_list_tools',
      input: { server: action.discover.server, tool: action.discover.name } };
    if (action.calls) {
      assert.equal(action.calls.length, 1);
      const { server, name, args } = action.calls[0];
      return { type: 'tool_use', id: 'toolu_' + n,
        name: engine === 'pi' ? 'cindy_mcp_call_tool' : `mcp__${server}__${name}`,
        input: engine === 'pi' ? { server, tool: name, args } : args };
    }
    return { type: 'text', text: action.answer };
  }
  if (action.calls) {
    // Codex 0.166 executes genuine MCP calls via its code-mode tool. Each
    // separate await below invokes the real host handler, not a fake queue API.
    const source = action.calls.map(({ server, name, args }) =>
      `text(await tools.mcp__${server}__${name}(${JSON.stringify(args)}));`).join('\n');
    assert.ok(body.tools?.some(t => t.name === 'exec'), 'Native exec tool is not exposed');
    return { type: 'custom_tool_call', id: 'fc_' + n, call_id: 'call_' + n, name: 'exec', input: source };
  }
  return { type: 'message', id: 'msg_' + n, role: 'assistant', status: 'completed',
    content: [{ type: 'output_text', text: action.answer, annotations: [] }] };
}

// Same minimal native Messages stream as session-handoff.e2e.mjs, used
// for Claude and Pi's Anthropic-compatible BYOM provider.
function sendAnthropic(response, body, block, n) {
  const isTool = block.type === 'tool_use';
  const stop = isTool ? 'tool_use' : 'end_turn';
  const usage = { input_tokens: 10, output_tokens: 5 };
  const message = { type: 'message', id: 'msg_' + n, role: 'assistant',
    model: body.model, content: [], stop_reason: null, stop_sequence: null, usage };
  if (!body.stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ...message, content: [block], stop_reason: stop }));
    return;
  }
  const events = [
    ['message_start', { message }],
    ['content_block_start', { index: 0, content_block: isTool ? { ...block, input: {} } : { ...block, text: '' } }],
    ['content_block_delta', { index: 0, delta: isTool
      ? { type: 'input_json_delta', partial_json: JSON.stringify(block.input) }
      : { type: 'text_delta', text: block.text } }],
    ['content_block_stop', { index: 0 }],
    ['message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }],
    ['message_stop', {}],
  ];
  response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
  response.end(events.map(([type, props]) => `event: ${type}\ndata: ${JSON.stringify({ type, ...props })}\n\n`).join(''));
}

const server = createServer(async (request, response) => {
  try {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && pathname === '/v1/models') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: model }] }));
      return;
    }
    if (request.method === 'POST' && pathname.endsWith('/count_tokens')) {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{"input_tokens":10}');
      return;
    }
    if (request.method !== 'POST' || pathname !== (engine === 'codex' ? '/v1/responses' : '/v1/messages')) {
      response.writeHead(404).end(); return;
    }
    assert.ok(request.headers.authorization === `Bearer ${fakeKey}` || request.headers['x-api-key'] === fakeKey,
      'Only the synthetic fixture credential is valid');
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    assert.equal(body.model, model, 'Unexpected fixture model');
    const n = ++sequence;
    const input = engine === 'codex' ? body.input ?? [] : body.messages ?? [];
    const rawPrompt = textOf(input.findLast(row => row.role === 'user'
      && !(Array.isArray(row.content) && row.content.some(block => block.type === 'tool_result')))?.content);
    // Native Claude's auxiliary title model receives a <session> copy of the
    // prompt. It is a real HTTP request but NOT a conversation turn. Record it
    // separately; never deduplicate repeated conversation requests.
    const auxiliary = /^<session>\s*[\s\S]*<\/session>\s+Write the title in the predominant language of the session/.test(rawPrompt)
      ? 'title' : undefined;
    // Claude/Pi can include SDK-owned environment and system reminders inside
    // the user envelope. Do not persist that unrelated local context.
    const prompt = rawPrompt.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
    const toolOutput = engine === 'codex'
      ? input.filter(row => /call_output$/.test(row.type ?? ''))
      : input.flatMap(row => Array.isArray(row.content) ? row.content : [])
        .filter(block => block.type === 'tool_result')
        .map(block => ({ call_id: block.tool_use_id, output: block.content }));
    const keys = auxiliary ? [] : [...plans.keys()].filter(key => prompt.includes(key));
    assert.ok(keys.length <= 1, 'Unexpected multiple control prompts in one request');
    const key = keys[0];
    // Store only fixture marker-bearing conversation text, not headers,
    // credentials, system prompts, or arbitrary tool output/account data.
    const messageIds = [...prompt.matchAll(/QB_[A-Z0-9]+_M[0-9]+/g)].map(m => m[0]);
    const record = { n, engine, auxiliary, key: key ?? null, messageIds, orcaReport: prompt.includes('[Auto-bridged:'), prompt: key || messageIds.length || prompt.includes('Auto-bridged batch') ? prompt : '[auxiliary request]',
      toolResults: toolOutput.map(row => ({
        callId: row.call_id, queueIds: [...JSON.stringify(row.output ?? '').matchAll(/queued_message_id[\\\\" :]+([a-zA-Z0-9_-]+)/g)].map(m => m[1]),
        rejected: /"ok"\s*:\s*false|\\\"ok\\\"\s*:\s*false|unsupported call|TypeError/.test(JSON.stringify(row.output ?? '')),
      })) };
    requests.push(record);
    await appendFile(path.join(evidenceDir, 'requests.jsonl'), JSON.stringify(record) + '\n');
    if (key) {
      const current = plans.get(key);
      assert.ok(current.count < current.steps.length, 'Unexpected extra request for ' + key);
    }
    let action = auxiliary === 'title' ? answer('Queue batch fixture')
      : key ? plans.get(key).steps[plans.get(key).count++] : answer(
      messageIds.length ? 'QB_REPLY ' + messageIds.join(' ')
      : prompt.includes('Auto-bridged batch') ? 'QB_REPORTS_RECEIVED' : 'QB_AUX_REPLY');
    if (action.hold) {
      const wait = deferred();
      pending.set(action.hold, wait);
      response.on('close', () => wait.resolve(null));
      action = await wait.promise;
      if (!action) return;
    }
    const item = outputItem(action, n, body);
    record.response = item.type === 'message' ? item.content[0].text
      : item.type === 'text' ? item.text : 'MCP_CALL';
    if (engine !== 'codex') {
      sendAnthropic(response, body, item, n);
      return;
    }
    const id = 'resp_' + n;
    response.writeHead(200, { 'content-type': 'text/event-stream', connection: 'close' });
    const events = [
      { type: 'response.created', response: { id, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { id, status: 'completed', output: [item], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } },
    ];
    response.end(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''));
  } catch (error) {
    fixtureError ??= error;
    if (!response.headersSent) response.writeHead(400);
    response.end();
  }
});

async function exercise(page, url) {
  const evaluate = (fn, arg) => page.evaluate(fn, arg);
  const wait = (label, read, timeout = 45_000) => until(label, async () => {
    if (fixtureError) throw fixtureError;
    return read();
  }, timeout);
  const provider = await evaluate(async ({ url, providerId, model, fakeKey, engine }) =>
    window.electronAPI.maker.createCustomProvider({
      id: providerId, name: 'Queue batch loopback fixture', auth: { method: 'apiKey' },
      runtimes: { [engine]: { baseUrl: engine === 'codex' ? url : url.replace(/\/v1$/, ''),
        wireProtocol: engine === 'codex' ? 'openai-responses' : 'anthropic-messages', models: [{ id: model, name: model }] } },
    }, { [engine]: fakeKey }), { url, providerId, model, fakeKey, engine });
  assert.ok(provider.ok, 'Failed to configure fixture provider');
  const create = async (name, permissionMode = 'bypassPermissions') => (await evaluate(({ name, workdir, providerId, model, dbEngine, permissionMode }) =>
    window.electronAPI.localDb.sessions.create({
      title: name, workingDir: workdir, workspaceKind: 'project', agentKind: dbEngine,
      model, providerId, permissionMode, effort: 'medium',
    }), { name, workdir, providerId, model, dbEngine, permissionMode })).id;
  const queue = id => evaluate(id => window.electronAPI.maker.input.getProjection(id), id);
  // IPC returns newest first, including the rowid tie-break for same-ms
  // inserts. Reverse that real order to compare the visible chronology.
  const rows = async id => (await evaluate(id => window.electronAPI.localDb.messages.list(id, { limit: 100 }), id)).reverse();
  const content = row => textOf(row.content);
  const userRows = async id => (await rows(id)).filter(row => row.role === 'user');
  const task = id => evaluate(id => window.electronAPI.localDb.sessions.get(id), id);
  const idle = async id => {
    const row = await task(id);
    return !!row.lastTurnEndedAt && row.lastTurnEndedAt >= row.activeTurnStartedAt;
  };
  const send = async (id, text, permissionMode = 'bypassPermissions') => {
    const clientId = randomUUID();
    await evaluate(({ id, text, clientId, workdir, model, providerId, permissionMode, engine }) => window.electronAPI.maker.input.enqueue(id, {
      clientId, text, persistedContent: text, workingDir: workdir, model, effort: 'medium', permissionMode,
      chatMessage: { clientId, role: 'user', content: text },
      createOpts: { agentKind: engine, workingDir: workdir, model, providerId, effort: 'medium', permissionMode, makerMemoryEnabled: false },
    }), { id, text, clientId, workdir, model, providerId, permissionMode, engine });
    return clientId;
  };
  const waitHold = name => wait('fixture hold ' + name, () => pending.has(name));
  const queued = (id, ids) => wait('queue ' + ids.join(','), async () => {
    const projection = await queue(id);
    const found = projection.pendingQueue.map(row => ids.find(id => JSON.stringify(row).includes(id)));
    return JSON.stringify(found) === JSON.stringify(ids) ? projection.pendingQueue : null;
  });
  const incoming = (ids, report = false) => requests.filter(r => r.engine === engine && !r.auxiliary && !r.key && r.orcaReport === report
    && r.messageIds.some(id => ids.includes(id)));
  const check = async (id, expected, excluded = [], kind = 'session') => {
    const all = [...expected.flat(), ...excluded];
    await wait('all expected receiver user rows and idle', async () => {
      const history = await userRows(id);
      const replies = (await rows(id)).filter(row => row.role === 'assistant' && content(row).includes('QB_REPLY')
        && all.some(mark => content(row).includes(mark)));
      return replies.length >= expected.length && expected.flat().every(mark => history.some(row => content(row).includes(mark)))
        && (await queue(id)).pendingQueue.length === 0 && await idle(id);
    });
    const records = incoming(all, kind === 'report');
    assert.deepEqual(records.map(r => r.messageIds.filter(id => all.includes(id))), expected, 'receiver native requests');
    for (const [i, group] of expected.entries()) {
      if (group.length > 1 && kind === 'session') {
        assert.match(records[i].prompt, new RegExp(`\\[${group.length} queued messages, in the order they were sent\\]`));
        for (const [j, msg] of group.entries()) assert.ok(records[i].prompt.includes(`[Message ${j + 1} of ${group.length}]\n${msg}`));
      } else assert.doesNotMatch(records[i].prompt, /\[Message \d+ of \d+\]/);
    }
    const history = (await userRows(id)).filter(row => all.some(mark => content(row).includes(mark)));
    assert.deepEqual(history.map(row => all.find(mark => content(row).includes(mark))), expected.flat());
    assert.equal(new Set(history.map(row => row.clientId)).size, expected.flat().length);
    let offset = 0;
    for (const group of expected) {
      const members = history.slice(offset, offset + group.length);
      for (const row of members) {
        const meta = typeof row.agentMeta === 'string' ? JSON.parse(row.agentMeta) : row.agentMeta;
        if (group.length > 1) assert.equal(meta?.queuedBatchHeadClientId, members[0].clientId);
        else assert.equal(meta?.queuedBatchHeadClientId, undefined);
      }
      offset += group.length;
    }
    const replies = (await rows(id)).filter(row => row.role === 'assistant' && content(row).includes('QB_REPLY')
      && all.some(mark => content(row).includes(mark)));
    assert.equal(replies.length, expected.length, 'one answer per native request');
    observations.push({
      engine, sessionId: id, groups: expected, excluded, requestNumbers: records.map(r => r.n),
      userRows: history.map(row => {
        const meta = typeof row.agentMeta === 'string' ? JSON.parse(row.agentMeta) : row.agentMeta;
        return { clientId: row.clientId, marker: all.find(mark => content(row).includes(mark)),
          batchHead: meta?.queuedBatchHeadClientId, originKind: meta?.origin?.kind,
          senderSessionId: meta?.origin?.senderSessionId };
      }),
      replyCount: replies.length,
    });
    return history;
  };
  const msg = (s, n) => marker(s, 'M' + n);
  const relay = (s, name, receiver, messages) => plan(marker(s, name), [
    { calls: messages.map(message => handoff(receiver, message)) }, answer('QB_RELAY_DONE_' + s),
  ]);
  const assertReceipts = (items) => {
    const receiptIds = new Set(requests.flatMap(r => r.toolResults.flatMap(result => result.queueIds)));
    for (const item of items) assert.ok(receiptIds.has(item.clientId), 'MCP receipt did not name queue row ' + item.clientId);
  };
  const startRelay = async (s, receiver, sender, messages) => {
    const key = relay(s, 'RELAY', receiver, messages);
    await send(receiver, plan(marker(s, 'START'), [{ calls: [handoff(sender, key)] }, gate(s)]));
    await waitHold(s);
    const items = await queued(receiver, messages);
    await wait('sender finished and returned receipt', () => idle(sender));
    assertReceipts(items);
    return items;
  };
  const scenario = async (name, fn) => {
    if (chosen && !chosen.includes(name)) return;
    const start = Date.now();
    console.log('RUN', engine, name);
    try {
      await fn();
      outcomes.push({ engine, name, status: 'passed', durationMs: Date.now() - start });
      console.log('PASS', engine, name);
    } catch (error) {
      outcomes.push({ engine, name, status: 'failed', durationMs: Date.now() - start, error: error.message });
      process.exitCode = 1;
      if (fixtureError) throw error;
      // Independent cases create independent tasks. Release any held model
      // responses so a failing assertion does not block later regression cases.
      for (const name of [...pending.keys()]) release(name);
      console.error('FAIL', engine, name, error.message);
    }
  };

  let p1;
  if (!chosen || chosen.includes('P1') || chosen.includes('P2')) {
    await scenario('P1', async () => {
      const receiver = await create('P1 receiver'), sender = await create('P1 sender');
      const messages = [1, 2, 3].map(n => msg('P1', n));
      const admitted = await startRelay('P1', receiver, sender, messages);
      release('P1');
      const history = await check(receiver, [messages]);
      assert.deepEqual(history.map(row => row.clientId), admitted.map(row => row.clientId));
      p1 = { receiver, messages, history };
    });
    await scenario('P2', async () => {
      assert.ok(p1, 'P2 requires P1');
      const { receiver, history, messages } = p1;
      await page.evaluate(id => { location.hash = '#/cc-agent/' + id; }, receiver);
      const row = index => page.locator(`[data-message-client-id="${history[index].clientId}"]`);
      await assert.rejects(evaluate(({ receiver, clientId }) =>
        window.electronAPI.maker.rewindCommit(receiver, clientId, { requireLatestUser: true }),
      { receiver, clientId: history[2].clientId }), /REWIND_TARGET_NOT_LATEST/);
      const edit = row(2).getByRole('button', { name: /编辑|^Edit$/ });
      await edit.waitFor({ timeout: 30_000 });
      assert.ok(await edit.isDisabled());
      // The message toolbar is intentionally transparent and ignores pointer
      // events until the user hovers the message. Reveal it first, then hover
      // the tooltip trigger wrapping the disabled edit button (not the button).
      await row(2).getByText(messages[2], { exact: true }).hover();
      await edit.locator('..').hover();
      await page.getByRole('tooltip').filter({ hasText: /这条和前面的消息在同一轮里发出，请回退这一轮后重新发送|same turn/ }).waitFor();
      await page.screenshot({ path: path.join(evidenceDir, 'P2-edit.png') });
      // A live turn cannot provide an exact batch withdrawal list. The dialog
      // must explain the actual next step, not claim a stop timeout.
      await send(receiver, plan(marker('P2', 'BUSY'), [gate('P2-BUSY')]));
      await waitHold('P2-BUSY');
      await row(1).getByText(messages[1], { exact: true }).hover();
      await row(1).getByRole('button', { name: /更多消息操作|More message actions/i }).click();
      await page.getByRole('menuitem', { name: /回到此处|Rewind/i }).click();
      const dialog = page.getByRole('alertdialog');
      await dialog.waitFor();
      await dialog.getByText(/任务正在运行。请先停止任务，再回退这一组消息。|The task is running. Stop it before rewinding this group of messages./).waitFor();
      assert.equal(await dialog.getByRole('button', { name: /确认回退|停止并回退|Confirm rewind|Stop and rewind/i }).count(), 0);
      assert.doesNotMatch(await dialog.innerText(), /等待任务停止超时|did not stop in time/);
      await page.screenshot({ path: path.join(evidenceDir, 'P2-running-batch.png') });
      release('P2-BUSY');
      await wait('busy turn finished before rewind preview', () => idle(receiver));
      for (const message of messages) await dialog.getByText(message, { exact: true }).waitFor();
      await page.screenshot({ path: path.join(evidenceDir, 'P2-preview.png') });
      await dialog.getByRole('button', { name: /确认回退|Confirm rewind/i }).click();
      await wait('rewound whole batch', async () => {
        const history = await userRows(receiver);
        return !history.some(row => messages.some(m => content(row).includes(m)))
          && history.some(row => content(row).includes(marker('P1', 'START')));
      });
      await page.screenshot({ path: path.join(evidenceDir, 'P2-result.png') });
    });
  }

  await scenario('N1', async () => {
    const receiver = await create('N1 receiver'), a = await create('N1 sender A'), b = await create('N1 sender B');
    const messages = [1, 2, 3].map(n => msg('N1', n));
    const first = plan(marker('N1', 'RELAYA'), [{ calls: [handoff(receiver, messages[0])] }, gate('N1-A'), answer('QB_RELAY_DONE_N1A')]);
    const second = plan(marker('N1', 'RELAYB'), [gate('N1-B'), answer('QB_RELAY_DONE_N1B')]);
    await send(receiver, plan(marker('N1', 'START'), [{ calls: [handoff(a, first), handoff(b, second)] }, gate('N1')]));
    await waitHold('N1'); await waitHold('N1-A'); await waitHold('N1-B');
    await queued(receiver, [messages[0]]);
    release('N1-B', { calls: [handoff(receiver, messages[1])] });
    await queued(receiver, messages.slice(0, 2));
    release('N1-A', { calls: [handoff(receiver, messages[2])] });
    await queued(receiver, messages);
    release('N1');
    const history = await check(receiver, messages.map(m => [m]));
    assert.deepEqual(history.map(row => (typeof row.agentMeta === 'string'
      ? JSON.parse(row.agentMeta) : row.agentMeta)?.origin?.senderSessionId), [a, b, a]);
  });

  await scenario('N2', async () => {
    const receiver = await create('N2 receiver'), sender = await create('N2 sender');
    const messages = [1, 2, 3].map(n => msg('N2', n));
    const oldRelay = relay('N2', 'OLD', receiver, [messages[1]]);
    const newRelay = relay('N2', 'NEW', receiver, [messages[0], messages[2]]);
    await send(receiver, plan(marker('N2', 'START'), [{ calls: [handoff(sender, oldRelay)] }, gate('N2-OLD'), gate('N2')]));
    await waitHold('N2-OLD');
    const [old] = await queued(receiver, [messages[1]]);
    await wait('old sender finished', () => idle(sender));
    assertReceipts([old]);
    // Real /clear generation fence revokes the old admitted delivery only.
    await evaluate(id => window.electronAPI.maker.input.clearSession(id), sender);
    release('N2-OLD', { calls: [handoff(sender, newRelay)] });
    await waitHold('N2');
    const admitted = await queued(receiver, [messages[1], messages[0], messages[2]]);
    await wait('new sender finished', () => idle(sender));
    assertReceipts(admitted);
    await evaluate(({ receiver, clientId }) => window.electronAPI.maker.input.move(receiver, clientId, 2), { receiver, clientId: old.clientId });
    await queued(receiver, messages);
    release('N2');
    const history = await check(receiver, [[messages[0], messages[2]]], [messages[1]]);
    assert.deepEqual(history.map(row => row.clientId), [admitted[1].clientId, admitted[2].clientId]);
  });

  await scenario('N3', async () => {
    const receiver = await create('N3 receiver'), sender = await create('N3 sender');
    const messages = [1, 2].map(n => msg('N3', n));
    await send(receiver, plan(marker('N3', 'START'), [gate('N3')]));
    await waitHold('N3');
    // Direct owner input, not a reply to its original sender: real delegation.
    await send(sender, plan(marker('N3', 'OWNER'), [{ calls: messages.map(message => handoff(receiver, message)) }, answer('QB_RELAY_DONE_N3')]));
    await queued(receiver, messages); release('N3');
    const history = await check(receiver, messages.map(m => [m]));
    for (const row of history) assert.ok(JSON.stringify(row.agentMeta).includes('delegatedText'), 'missing verified delegation');
  });

  await scenario('N4', async () => {
    const receiver = await create('N4 receiver'), sender = await create('N4 sender');
    const messages = [1, 2].map(n => msg('N4', n));
    // Admit the sender's relay while the receiver is in Full Access, then
    // start a tool-free held receiver turn in Ask. Tightening a *running*
    // Codex turn would interrupt it, so change at idle and loosen at runtime.
    const key = plan(marker('N4', 'RELAY'), [gate('N4-FIRST'), gate('N4-SECOND'), answer('QB_RELAY_DONE_N4')]);
    await send(receiver, plan(marker('N4', 'SETUP'), [{ calls: [handoff(sender, key)] }, answer('QB_READY_N4_SETUP')]));
    await waitHold('N4-FIRST');
    await wait('N4 setup idle', () => idle(receiver));
    await evaluate(id => window.electronAPI.maker.setPermissionMode(id, 'ask'), receiver);
    await send(receiver, plan(marker('N4', 'START'), [gate('N4')]), 'ask');
    await waitHold('N4');
    release('N4-FIRST', { calls: [handoff(receiver, messages[0])] });
    await waitHold('N4-SECOND');
    await queued(receiver, [messages[0]]);
    await evaluate(id => window.electronAPI.maker.setPermissionMode(id, 'bypassPermissions'), receiver);
    release('N4-SECOND', { calls: [handoff(receiver, messages[1])] });
    const pendingRows = await queued(receiver, messages);
    assert.notEqual(pendingRows[0].permissionMode, pendingRows[1].permissionMode,
      'runtime setting did not differ across queued rows');
    release('N4'); await check(receiver, messages.map(m => [m]));
  });

  await scenario('N5', async () => {
    const receiver = await create('N5 receiver'), sender = await create('N5 sender');
    const messages = [1, 2, 3].map(n => msg('N5', n));
    await startRelay('N5', receiver, sender, messages);
    const before = await queued(receiver, messages);
    await evaluate(({ receiver, clientId }) => window.electronAPI.maker.input.setHold(receiver, clientId), { receiver, clientId: before[1].clientId });
    release('N5');
    await wait('hold stopped drain', async () => await idle(receiver) && incoming(messages).length === 1
      && (await queue(receiver)).pendingQueue.length === 2);
    assert.deepEqual(incoming(messages).map(r => r.messageIds), [[messages[0]]]);
    const held = await queued(receiver, messages.slice(1));
    assert.equal(held[0].clientId, before[1].clientId);
    await evaluate(id => window.electronAPI.maker.input.setHold(id, null), receiver);
    await check(receiver, [[messages[0]], messages.slice(1)]);
  });

  await scenario('R1', async () => {
    const receiver = await create('R1 receiver');
    const messages = [1, 2, 3].map(n => msg('R1', n));
    await send(receiver, plan(marker('R1', 'START'), [gate('R1')]));
    await waitHold('R1');
    for (const message of messages) await send(receiver, message);
    await queued(receiver, messages); release('R1');
    await check(receiver, messages.map(m => [m]));
  });

  const enableWorker = async (lead, initialTask, label) => {
    // Same UI admission path as opening collaboration from the composer.
    const result = await evaluate(({ lead, initialTask, label, model, providerId }) =>
      window.electronAPI.maker.enableOrca(lead, {
        workerAgent: 'codex', model, providerId, workerPermissionMode: 'bypassPermissions',
        role: 'tester', label, delegateTask: initialTask,
      }), { lead, initialTask, label, model, providerId });
    assert.ok(result.workerSessionId, 'Worker was not created');
    return result.workerSessionId;
  };
  const stopTeam = id => evaluate(id => window.electronAPI.maker.disableOrca(id), id);
  await scenario('R2', async () => {
    const lead = await create('R2 lead');
    await send(lead, plan(marker('R2', 'LEADSEED'), [answer('QB_LEAD_READY_R2')]));
    await wait('lead ready', () => idle(lead));
    const worker = await enableWorker(lead, plan(marker('R2', 'WORKERSTART'), [gate('R2-W')]), 'R2-worker');
    await waitHold('R2-W');
    const messages = [1, 2, 3].map(n => msg('R2', n));
    await send(lead, plan(marker('R2', 'SEND'), [{ calls: messages.map(m => workerSend(worker, m)) }, answer('QB_LEAD_SENT_R2')]));
    await queued(worker, messages);
    release('R2-W');
    await check(worker, [messages], [], 'orca');
    await stopTeam(lead);
  });

  await scenario('R3', async () => {
    const lead = await create('R3 lead');
    await send(lead, plan(marker('R3', 'LEADSEED'), [answer('QB_LEAD_READY_R3')]));
    await wait('lead ready', () => idle(lead));
    const first = await enableWorker(lead, plan(marker('R3', 'W1START'), [gate('R3-W1')]), 'R3-worker-one');
    await waitHold('R3-W1');
    const secondTask = plan(marker('R3', 'W2START'), [gate('R3-W2')]);
    await send(lead, plan(marker('R3', 'START'), [{ calls: [tool('cindy_orca', 'create_worker', {
      role: 'tester', label: 'R3-worker-two', agent: 'codex', model, provider_id: providerId, initial_task: secondTask,
    })] }, gate('R3')]));
    await waitHold('R3'); await waitHold('R3-W2');
    const workerRows = await evaluate(id => window.electronAPI.localDb.orcaWorkflows.listWorkersByLead(id), lead);
    assert.equal(workerRows.length, 2);
    const second = workerRows.find(w => w.sessionId !== first).sessionId;
    const messages = [msg('R3', 1), msg('R3', 2)];
    // Neither Worker calls send_to_lead. Actual turn completion therefore drives
    // both durable system fallback reports while the Lead's native request is held.
    release('R3-W1', answer(messages[0]));
    await queued(lead, [messages[0]]);
    release('R3-W2', answer(messages[1]));
    const reportRows = await queued(lead, messages);
    assert.equal(reportRows.length, 2);
    release('R3');
    const history = await check(lead, [messages], [], 'report');
    const [wire] = incoming(messages, true);
    assert.match(wire.prompt, /\[Auto-bridged batch: 2 worker reports\]/);
    assert.equal([...wire.prompt.matchAll(/\[From Orca Worker [^\n]+worker_id:/g)].length, 2);
    assert.equal([...wire.prompt.matchAll(/\[Auto-bridged: worker 已完成，系统自动回传结果\]/g)].length, 2);
    assert.equal(history.length, 2);
    for (const row of history) assert.match(content(row), /orcaSource.*worker/);
    assert.ok(first !== second);
    await stopTeam(lead);
  });

  await scenario('R5', async () => {
    const lead = await create('R5 lead');
    await send(lead, plan(marker('R5', 'LEADSEED'), [answer('QB_LEAD_READY_R5')]));
    await wait('lead ready', () => idle(lead));
    const first = await enableWorker(lead, plan(marker('R5', 'W1START'),
      [gate('R5-W1'), gate('R5-W1-NEXT'), answer('QB_WORKER_ONE_DONE')]), 'R5-worker-one');
    await waitHold('R5-W1');
    const secondTask = plan(marker('R5', 'W2START'), [gate('R5-W2'), answer('QB_WORKER_TWO_DONE')]);
    await send(lead, plan(marker('R5', 'START'), [{ calls: [tool('cindy_orca', 'create_worker', {
      role: 'reviewer', label: 'R5-worker-two', agent: 'codex', model, provider_id: providerId, initial_task: secondTask,
    })] }, gate('R5')]));
    await waitHold('R5'); await waitHold('R5-W2');
    const workers = await evaluate(id => window.electronAPI.localDb.orcaWorkflows.listWorkersByLead(id), lead);
    assert.equal(workers.length, 2);
    const a = workers.find(w => w.sessionId === first);
    const b = workers.find(w => w.sessionId !== first);
    assert.ok(a && b && a.id !== b.id);
    const messages = [1, 2, 3].map(n => msg('R5', n));
    const report = (worker, message) => ({ calls: [tool('orca_worker_bridge', 'send_to_lead', {
      worker_id: worker.id, message, delivery: 'queue',
    })] });
    // Real MCP calls, with the fixture gates ensuring A/B/A arrival order while
    // the Lead is busy. Both Workers send explicit reports, not fallback results.
    release('R5-W1', report(a, messages[0]));
    await queued(lead, messages.slice(0, 1)); await waitHold('R5-W1-NEXT');
    release('R5-W2', report(b, messages[1]));
    await queued(lead, messages.slice(0, 2));
    release('R5-W1-NEXT', report(a, messages[2]));
    const admitted = await queued(lead, messages);
    await wait('workers settled', async () => await idle(a.sessionId) && await idle(b.sessionId));
    assertReceipts(admitted);
    release('R5');
    const history = await check(lead, [messages], [], 'orca');
    const [wire] = incoming(messages);
    assert.match(wire.prompt, /\[3 worker reports, in the order they were sent\]/);
    assert.doesNotMatch(wire.prompt, /\[Auto-bridged(?: batch)?:/);
    const senders = [a, b, a];
    for (const [i, worker] of senders.entries()) {
      assert.ok(wire.prompt.includes(`[From Orca Worker ${worker.role} (worker_id: ${worker.id})]\n${messages[i]}`));
      const row = history[i];
      const meta = typeof row.agentMeta === 'string' ? JSON.parse(row.agentMeta) : row.agentMeta;
      assert.equal(meta.origin.senderSessionId, worker.sessionId);
      assert.equal(meta.origin.senderLabel, worker.role);
      assert.equal(JSON.parse(content(row)).content, messages[i]);
    }
    await stopTeam(lead);
  });

  await scenario('R4', async () => {
    const receiver = await create('R4 receiver'), sender = await create('R4 sender');
    const messages = [msg('R4', 1)];
    const admitted = await startRelay('R4', receiver, sender, messages); release('R4');
    const history = await check(receiver, [messages]);
    assert.equal(history[0].clientId, admitted[0].clientId);
  });
}

let connection;
let page;
let launchChild;
let failure;
let ownsSandbox = false;
const startedAt = Date.now();
try {
  await mkdir(profile, { mode: 0o700 });
  ownsSandbox = true;
  await writeFile(path.join(profile, 'native-provider-auth.json'), JSON.stringify({
    revoked: { anthropic: 'queue-batch-e2e', openai: 'queue-batch-e2e', xai: 'queue-batch-e2e' },
  }), { flag: 'wx', mode: 0o600 });
  await mkdir(workdir);
  const modelPort = await listen(server);
  const reservation = createServer();
  const port = await listen(reservation);
  await close(reservation);
  const pid = await launchDesktop(port, sandbox, evidenceDir);
  connection = await verifyCdp(pid, port);
  page = await until('main Electron renderer', async () =>
    connection.browser.contexts().flatMap(c => c.pages()).find(p =>
      /^http:\/\/localhost:\d+\/(?:#\/cc-agent(?:\/|$)|$)/.test(p.url())));
  // The process/commit verdict can precede renderer boot, auth and Maker
  // preparation. Do not mutate the fixture until the normal owner DB and
  // provider reads are available (also survives the renderer boot auto-reload).
  await until('local mock owner, database and Maker readiness', async () => {
    try {
      return await page.evaluate(async () => {
        const api = window.electronAPI;
        if (!api?.maker?.input || !document.body?.innerText.trim()) return false;
        const auth = await api.authInitialize();
        if (auth.dataOwnerId !== 'local-v1') return false;
        const database = await api.localDb.ensureReady('local-v1');
        if (!database.ready) return false;
        const providers = await api.maker.listProviders();
        return Array.isArray(providers.providers);
      });
    } catch { return false; }
  }, 120_000);
  await page.getByRole('textbox').first().waitFor({ timeout: 60_000 });
  for (const name of engines) {
    selectEngine(name);
    plans.clear();
    assert.equal(pending.size, 0, 'Previous engine left a held fixture response');
    await exercise(page, `http://127.0.0.1:${modelPort}/v1`);
  }
} catch (error) {
  failure = error instanceof Error ? error.message : String(error);
  console.error(error);
  if (page) await page.screenshot({ path: path.join(evidenceDir, 'failure.png') }).catch(() => {});
  process.exitCode = 1;
} finally {
  await writeFile(path.join(evidenceDir, 'requests.json'), JSON.stringify(requests, null, 2));
  await writeFile(path.join(evidenceDir, 'result.json'), JSON.stringify({ engines, outcomes, observations, failure, elapsedMs: Date.now() - startedAt }, null, 2));
  if (connection) {
    await Promise.race([
      (async () => {
        await connection.cdp.send('Browser.close').catch(() => {});
        await connection.browser.close().catch(() => {});
      })(), delay(5000),
    ]);
  }
  if (!connection && launchChild?.exitCode === null && launchChild.pid) {
    const { processes, error } = scanProcessTable();
    if (!error && processes.some(p => p.pid === launchChild.pid && p.ppid === process.pid)) {
      const owned = new Set([launchChild.pid]);
      for (;;) {
        const descendants = processes.filter(p => owned.has(p.ppid) && !owned.has(p.pid));
        if (!descendants.length) break;
        descendants.forEach(p => owned.add(p.pid));
      }
      // Only our own still-parented process tree, never a checkout-wide kill.
      for (const pid of [...owned].reverse()) {
        try { process.kill(pid, 'SIGTERM'); } catch { /* already exited */ }
      }
    }
  }
  if (server.listening) await close(server);
  try {
    if (ownsSandbox) await removeSandbox(profile);
    await rm(workdir, { recursive: true, force: true });
  } catch (error) {
    console.error('Could not clean test profile:', error.message);
    process.exitCode = 1;
  }
  console.log(`REPORT=${evidenceDir}`);
}
