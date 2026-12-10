import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { request } from 'node:https';
import { mkdtemp, readdir, readFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { pickArchive } from '../packaged-attach/artifacts.mts';
import { parseDriverArgs } from '../packaged-attach/driver.mts';
import { latestTurn, startAuthFixture, startModelFixture, writeEndpointManifest, writeFakeSecretTool } from '../packaged-attach/fixtures.mts';
import { readEventFrames, spawnWithHostLog } from '../packaged-attach/host.mts';
import { checkCounts, countReplies, Latch, replyText, taskInput } from '../packaged-attach/latch.mts';
import { assertRunAllowed, claimRunDir, EXIT, exitCodeOf, settleExit, until, writeJsonAtomic } from '../packaged-attach/run-dir.mts';
import { isolatedEnv } from '../shared/packaged-env.mts';

async function withTemp(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(await realpath(os.tmpdir()), 'packaged attach '));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

const exitOf = async (run: () => unknown) => {
  try { await run(); } catch (error) { return exitCodeOf(error); }
  return EXIT.ok;
};

test('latch counts each held request once and ignores a second release', () => {
  const seen: string[] = [];
  const latch = new Latch(event => seen.push(`${event.event}:${event.turn}`));
  const id = latch.hold('first');
  assert.equal(latch.release(id), true);
  assert.equal(latch.release(id), false);
  latch.committed('first', 1);
  latch.committed('first', 1);
  latch.committed('first', 0);
  assert.deepEqual(seen, ['turn-held:first', 'released:first', 'release-ignored:first', 'turn-committed:first']);
  assert.doesNotThrow(() => latch.expect('A3', 'first', { requests: 1, commits: 1 }));
  assert.throws(() => latch.expect('A3', 'first', { requests: 1, commits: 2 }), /^Error: A3: first saw 1 request\(s\) and 1 commit\(s\)/);
  assert.throws(() => latch.release('request-9'), (error: unknown) => exitCodeOf(error) === EXIT.usage);
  const snapshot = latch.snapshot();
  latch.hold('queued');
  assert.equal(snapshot.holds.length, 1);
  assert.equal(exitCodeOf((() => { try { checkCounts(latch.snapshot(), 'A5', 'queued', { requests: 0, commits: 0 }); } catch (error) { return error; } })()), EXIT.assertion);
});

test('committed replies are counted per turn from either message list shape', () => {
  const rows = [
    { role: 'user', content: taskInput('first') },
    { role: 'assistant', content: [{ type: 'text', text: replyText('first') }] },
    { role: 'assistant', content: replyText('queued') },
    { role: 'tool', content: replyText('first') },
  ];
  assert.equal(countReplies(rows, 'first'), 1);
  assert.equal(countReplies({ messages: rows }, 'queued'), 1);
  assert.equal(countReplies([], 'first'), 0);
  assert.throws(() => countReplies({ items: rows }, 'first'), (error: unknown) => exitCodeOf(error) === EXIT.assertion);
});

test('Host log keeps stderr after stdout closes and appends across launches', async () => {
  await withTemp(async dir => {
    const log = path.join(dir, 'host.log');
    const script = "const { closeSync, writeSync } = require('node:fs'); writeSync(1, 'stdout;'); closeSync(1); writeSync(2, 'stderr;');";
    for (const launch of [1, 2]) {
      const { exit } = await spawnWithHostLog(process.execPath, ['-e', script], { cwd: dir }, log);
      assert.equal(await exit, 0);
      assert.equal(await readFile(log, 'utf8'), 'stdout;stderr;'.repeat(launch));
    }
  });
});

test('runs need CI and the GUI flag, and run-dirs are claimed exactly once', async () => {
  for (const env of [{}, { CI: 'true' }, { CINDY_TEST_ALLOW_GUI: '1' }, { CI: '1', CINDY_TEST_ALLOW_GUI: '1' },
    { CI: 'true', CINDY_TEST_ALLOW_GUI: '1', CINDY_TEST_HEADLESS_ONLY: '1' }]) {
    assert.equal(await exitOf(() => assertRunAllowed(env)), EXIT.environment, JSON.stringify(env));
  }
  assert.equal(await exitOf(() => assertRunAllowed({ CI: 'true', CINDY_TEST_ALLOW_GUI: '1' })), EXIT.ok);
  await withTemp(async dir => {
    const run = path.join(dir, 'run');
    const relative = path.relative(process.cwd(), path.join(dir, 'relative'));
    assert.equal(await exitOf(() => claimRunDir(relative)), EXIT.usage);
    assert.deepEqual(await readdir(dir), []);
    assert.equal(await exitOf(() => claimRunDir(run)), EXIT.ok);
    assert.equal(await exitOf(() => claimRunDir(run)), EXIT.usage);
    await writeJsonAtomic(path.join(run, 'latch.json'), { ok: true });
    assert.deepEqual(await readdir(run), ['latch.json']);
    assert.deepEqual(JSON.parse(await readFile(path.join(run, 'latch.json'), 'utf8')), { ok: true });
  });
  assert.equal(await exitOf(() => until('never', Date.now() + 20, () => undefined, 5)), EXIT.deadline);
  assert.equal(await until('now', Date.now() + 20, () => 0), 0);
  assert.equal(exitCodeOf(new assert.AssertionError({ message: 'x' })), EXIT.assertion);
  assert.equal(exitCodeOf(new Error('x')), EXIT.crash);
  assert.deepEqual([settleExit(EXIT.ok, EXIT.cleanup), settleExit(EXIT.assertion, EXIT.cleanup), settleExit(EXIT.ok, EXIT.ok)], [EXIT.cleanup, EXIT.assertion, EXIT.ok]);
});

test('every command that can start a Host refuses to run outside CI and creates nothing', async () => {
  const driver = fileURLToPath(new URL('../packaged-attach/driver.mts', import.meta.url));
  const base = { ...process.env };
  for (const key of ['CI', 'CINDY_TEST_ALLOW_GUI', 'CINDY_TEST_HEADLESS_ONLY']) delete base[key];
  const gates = [{}, { CINDY_TEST_ALLOW_GUI: '1' }, { CI: 'true' }, { CI: 'true', CINDY_TEST_ALLOW_GUI: '1', CINDY_TEST_HEADLESS_ONLY: '1' }];
  await withTemp(async dir => {
    const runs = ['start', 'scenario host-contract', '__serve'].flatMap(command => gates.map(gate => ({ command, gate })));
    await Promise.all(runs.map(({ command, gate }, index) => new Promise<void>((resolve, reject) => {
      const run = path.join(dir, `run-${index}`);
      const child = spawn(process.execPath, ['--experimental-strip-types', driver, ...command.split(' '), '--run-dir', run, '--host', run, '--commit', 'c'],
        { env: { ...base, ...gate }, stdio: ['ignore', 'ignore', 'pipe'] });
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      child.on('error', reject).on('close', code => {
        try {
          assert.equal(code, EXIT.environment, `${command} ${JSON.stringify(gate)}: ${stderr}`);
          assert.match(stderr, /need CI=true and CINDY_TEST_ALLOW_GUI=1/);
          resolve();
        } catch (error) { reject(error); }
      });
    })));
    assert.deepEqual(await readdir(dir), []);
  });
});

test('driver arguments reject anything that is not a complete request', async () => {
  const run = path.join(path.parse(process.cwd()).root, 'run');
  const usage = async (argv: string[], env = {}) => exitOf(() => parseDriverArgs(argv, env));
  for (const argv of [[], ['launch', '--run-dir', run], ['scenario', 'attach', '--run-dir', run, '--host', run, '--commit', 'c'],
    ['status', '--run-dir', 'run'], ['status', 'extra', '--run-dir', run], ['status', '--run-dir', run, '--deadline-s', '5'],
    ['status', '--run-dir', run, '--region', 'eu'], ['start', '--run-dir', run, '--commit', 'c'], ['start', '--run-dir', run, '--host', run],
    ['status', '--run-dir', run, '--unknown=x'], ['scenario', 'host-contract', 'x', '--run-dir', run, '--host', run, '--commit', 'c']]) {
    assert.equal(await usage(argv), EXIT.usage, argv.join(' '));
  }
  const started = parseDriverArgs(['start', '--run-dir', run, '--host', run], { GITHUB_SHA: 'abc' });
  assert.deepEqual([started.commit, started.region, started.deadlineS], ['abc', 'global', 600]);
  assert.equal(parseDriverArgs(['scenario', 'host-contract', '--run-dir', run, '--host', run, '--commit', 'c']).command, 'scenario');
  assert.equal(parseDriverArgs(['wait', '--run-dir', run, '--event', 'turn-held', '--turn', 'first']).event, 'turn-held');
});

test('model stand-in holds marked turns until released and answers background requests at once', async () => {
  const latch = new Latch();
  const model = await startModelFixture(latch);
  try {
    const post = (body: string, headers: Record<string, string> = {}) => fetch(`${model.baseUrl}/responses`,
      { method: 'POST', body, headers: { 'content-type': 'application/json', ...headers } }).then(response => response.text());
    assert.match(await post('{}'), /response\.completed/);
    assert.match(await post(JSON.stringify({ input: taskInput('first') }), { 'x-openai-subagent': 'memory_consolidation' }), /response\.completed/);
    assert.equal(model.background(), 2);
    const reply = post(JSON.stringify({ input: [taskInput('first'), replyText('first'), taskInput('queued')] }));
    await until('the held request', Date.now() + 5_000, () => (latch.requests('queued') ? true : undefined), 5);
    assert.equal(latch.requests('first'), 0);
    assert.equal(model.release('request-1'), true);
    const text = await reply;
    assert.match(text, /event: response\.output_item\.done/);
    assert.ok(text.includes(replyText('queued')) && text.trimEnd().endsWith('}'));
    assert.equal(model.release('request-1'), false);
    assert.equal(latestTurn('none'), undefined);
  } finally {
    await model.close();
  }
});

test('auth stand-in serves the seeded login over loopback TLS only to the right refresh token', async () => {
  await withTemp(async dir => {
    const auth = await startAuthFixture(dir, 'owner-a', 'refresh-a');
    try {
      const ca = await readFile(auth.caFile);
      const call = (pathname: string, body: unknown, authorization?: string) => new Promise<{ status: number; body: any }>((resolve, reject) => {
        const req = request(`${auth.baseUrl}${pathname}`, { method: 'POST', ca, headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) } }, response => {
          let raw = '';
          response.on('data', chunk => { raw += chunk; }).on('end', () => resolve({ status: response.statusCode!, body: JSON.parse(raw) }));
        });
        req.on('error', reject).end(JSON.stringify(body));
      });
      assert.equal((await call('/api/auth/refresh', { refreshToken: 'wrong' })).status, 401);
      const refreshed = await call('/api/auth/refresh', { refreshToken: 'refresh-a' });
      assert.equal(refreshed.body.membership.id, 'owner-a');
      assert.equal(auth.refreshes(), 1);
      assert.equal((await call('/api/me', null)).status, 404);
      assert.equal((await call('/api/me', null, `Bearer ${refreshed.body.accessToken}`)).body.passportId, 'owner-a');
    } finally {
      await auth.close();
    }
  });
});

test('fake keyring tool answers only its application, and endpoint manifests follow the region', { skip: process.platform === 'win32' }, async () => {
  await withTemp(async dir => {
    const tool = await writeFakeSecretTool(path.join(dir, 'bin'), 'CindyPackagedAttach', 'secret-1');
    const run = promisify(execFile);
    assert.equal((await run(tool, ['lookup', 'application', 'CindyPackagedAttach'])).stdout, 'secret-1\n');
    await assert.rejects(run(tool, ['lookup', 'application', 'Cindy']));
    await assert.rejects(writeFakeSecretTool(dir, 'x;rm', 'secret'), /shell-safe/);
    assert.equal(path.basename(await writeEndpointManifest(path.join(dir, 'e'), 'global', 'https://127.0.0.1:1')), 'endpoint.global.json');
    assert.equal(path.basename(await writeEndpointManifest(path.join(dir, 'e'), 'cn', 'https://127.0.0.1:1')), 'endpoint.json');
  });
});

test('host archives are picked by commit and region, and Host event frames keep their ids', async () => {
  const index = { commit: 'c1', target: 't', label: 'unversioned', archives: [{ region: 'cn' as const, version: '1', sha256: 'a' }, { region: 'global' as const, version: '1', sha256: 'b' }] };
  assert.equal(pickArchive(index, 'c1', 'global').sha256, 'b');
  assert.equal(await exitOf(() => pickArchive(index, 'c2', 'global')), EXIT.artifact);
  assert.equal(await exitOf(() => pickArchive({ ...index, archives: [index.archives[0]] }, 'c1', 'global')), EXIT.artifact);
  assert.equal(await exitOf(() => pickArchive({ ...index, archives: [index.archives[1], index.archives[1]] }, 'c1', 'global')), EXIT.artifact);
  const frames = readEventFrames('data: {"type":"host_stream"}\n\nid: 7\ndata: {"type":"message_created"}\n\nid: 8\ndata: nope\n\n: ping\n\n');
  assert.deepEqual(frames, [{ type: 'host_stream' }, { type: 'message_created', id: 7 }, { type: 'unparsed' }]);
  const env = isolatedEnv('/h', { PATH: '/bin', LC_ALL: 'C', SSH_AUTH_SOCK: 's', NODE_OPTIONS: '--x', https_proxy: 'p' });
  assert.deepEqual(env, { PATH: '/bin', HOME: '/h', USERPROFILE: '/h', LANG: 'zh_CN.UTF-8',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: '127.0.0.1,localhost' });
});
