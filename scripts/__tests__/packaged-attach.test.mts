import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { closeAttachedWindow, closeBrowser, DEFAULT_BROWSER_CLOSE_MS, PendingDesktop, readBrowserProcessPid } from '../packaged-attach/pending-desktop.ts';
import { request } from 'node:https';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { pickArchive } from '../packaged-attach/artifacts.mts';
import { parseDriverArgs } from '../packaged-attach/driver.mts';
import { latestTurn, startAuthFixture, startModelFixture, writeEndpointManifest, writeFakeSecretTool } from '../packaged-attach/fixtures.mts';
import { readEventFrames, spawnWithHostLog, stopHost, type HostRun } from '../packaged-attach/host.mts';
import { checkCounts, countReplies, Latch, replyText, taskInput } from '../packaged-attach/latch.mts';
import { assertRunAllowed, claimRunDir, EXIT, exitCodeOf, settleExit, until, writeJsonAtomic } from '../packaged-attach/run-dir.mts';
import { assertSignedOutEventsRejected, checkHostIdentity, checkRetainedMessages, checkStaleSubscription, checkWriterFiles, CLEANUP_GRACE_MS, cleanupDeadline, compareSnapshot, desktopLaunchPlatformOptions, desktopPackageDest, formatDesktopAttachmentExit, formatDesktopWindowEvidence, isExpectedHostConnection, isPackagedMainRendererUrl, parseDesktopWindowEvidence, privateTerminalExit, samePath, triggerPrivateTerminal, waitForAttachmentStage, windowCoverage, writerDescendants } from '../packaged-attach/window-checks.ts';
import {
  listProcesses,
  listWindowsProcessesNative,
  parsePosixProcessList,
  readProcessIdentity,
  readWindowsProcessIdentityNative,
  resolveWindowsProcessIdentity,
  resolveWindowsProcessList,
} from '../../apps/host/scripts/host-package-launch.ts';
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
    const runs = ['start', 'scenario host-contract', 'scenario attach', '__serve', 'launch-desktop'].flatMap(command => gates.map(gate => ({ command, gate })));
    await Promise.all(runs.map(({ command, gate }, index) => new Promise<void>((resolve, reject) => {
      const run = path.join(dir, `run-${index}`);
      const child = spawn(process.execPath, ['--experimental-strip-types', driver, ...command.split(' '), '--run-dir', run, '--host', run, '--desktop', run, '--commit', 'c'],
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

test('same PID with another start time or instance is a replacement after the window exits', () => {
  const before = { hostPid: 81, hostStarted: 'start-1', hostInstance: 'instance-1' };
  const same = { pid: 81, instanceId: 'instance-1' };
  checkHostIdentity(before, same, 'start-1');
  assert.throws(() => checkHostIdentity(before, same, 'start-2'), /A4/);
  assert.throws(() => checkHostIdentity(before, { ...same, pid: 82 }, 'start-1'), /A4/);
  assert.throws(() => checkHostIdentity(before, { ...same, instanceId: 'instance-2' }, 'start-1'), /A4/);
});

test('reattached window must show the same persisted message identities and queued client IDs', () => {
  const messages = [{ id: 'user-id', clientId: 'sent', role: 'user' }, { id: 'assistant-id', role: 'assistant' }];
  const queue = { pendingQueue: [{ clientId: 'queued' }] };
  const snapshot = { messages, queue };
  checkRetainedMessages(messages.slice(0, 1), messages);
  assert.throws(() => checkRetainedMessages(messages, messages.slice(1)), /A6/);
  for (const changed of [{ id: 'new-row' }, { clientId: 'new-input' }]) {
    const replacement = [{ ...messages[0], ...changed }, messages[1]];
    assert.throws(() => checkRetainedMessages(messages.slice(0, 1), replacement), /A6/);
    assert.throws(() => compareSnapshot(snapshot, { messages: replacement, queue }), /A6/);
  }
  compareSnapshot(snapshot, { messages: messages.slice().reverse(), queue });
  assert.throws(() => compareSnapshot(snapshot, { messages: messages.slice(0, 1), queue }), /A6/);
  assert.throws(() => compareSnapshot(snapshot, { messages: [messages[0], messages[0]], queue }), /A6/);
  assert.throws(() => compareSnapshot(snapshot, { messages, queue: { pendingQueue: [{ clientId: 'replacement' }] } }), /A6/);
});

test('only a complete terminal exit frame for this terminal and owner confirms private delivery', () => {
  const frame = { type: 'terminal_exit', id: 'a', ownerStamp: { dataOwnerId: 'x', ownerGeneration: 2 } };
  const packet = 'id: 38\ndata: ' + JSON.stringify(frame) + '\n\n';
  assert.ok(privateTerminalExit(packet, 'a', 'x', 2, 37));
  assert.ok(!privateTerminalExit(packet.slice(0, -1), 'a', 'x', 2, 37));
  assert.ok(!privateTerminalExit(packet, 'b', 'x', 2, 37));
  assert.ok(!privateTerminalExit(packet, 'a', 'y', 2, 37));
  assert.ok(!privateTerminalExit(packet, 'a', 'x', 1, 37));
  assert.ok(!privateTerminalExit(packet, 'a', 'x', 2, 38));
  const ended = { ended: true, failed: false, text: 'id: 37\ndata: {"type":"session_changed"}\n\n' };
  checkStaleSubscription(ended, 'private-id');
  for (const change of [{ ended: false }, { failed: true }, { text: 'data: private-id' }])
    assert.throws(() => checkStaleSubscription({ ...ended, ...change }, 'private-id'), /A8/);
});

test('non-JSON and keepalive SSE frames are skipped instead of failing the wait', async () => {
  const marker = 'id: 31\ndata: {"type":"session_changed","sessionId":"s","patch":{"title":"marker"}}\n\n';
  const junk = 'data: [DONE]\n\n: keepalive\n\ndata: not-json\n\n';
  assert.equal(await triggerPrivateTerminal({ ended: false, failed: false, text: junk + marker },
    { ended: false, failed: false, text: marker }, 's', 'marker', Date.now() + 50, async () => {}), 31);
  const frame = { type: 'terminal_exit', id: 'a', ownerStamp: { dataOwnerId: 'x', ownerGeneration: 2 } };
  assert.ok(privateTerminalExit(junk + 'id: 38\ndata: ' + JSON.stringify(frame) + '\n\n', 'a', 'x', 2, 37));
  assert.ok(!privateTerminalExit('id: 38\ndata: [DONE]\n\n', 'a', 'x', 2, 37));
});

test('window path comparison canonicalizes symlinks, rejects real-vs-missing and foreign files, and handles Windows case', async () => {
  await withTemp(async dir => {
    const realRoot = path.join(dir, 'real root');
    const aliasRoot = path.join(dir, 'alias root');
    await mkdir(realRoot, { recursive: true });
    await symlink(realRoot, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
    const target = path.join(realRoot, 'Cindy');
    const foreign = path.join(realRoot, 'Other');
    await writeFile(target, 'exe');
    await writeFile(foreign, 'other');

    assert.ok(samePath(path.join(aliasRoot, 'Cindy'), target));
    assert.ok(samePath(target, path.join(aliasRoot, 'Cindy')));
    assert.ok(!samePath(foreign, target));
    assert.ok(!samePath(path.join(realRoot, 'missing-exe'), target));
    if (process.platform !== 'win32') {
      assert.ok(!samePath(`${realRoot}/missing/../Cindy`, target));
    }
    assert.ok(!samePath(path.join(realRoot, 'Cindy.other'), target));

    const nonexistent = path.join(realRoot, 'absent.html');
    assert.ok(samePath(`${realRoot}${path.sep}nested${path.sep}..${path.sep}absent.html`, nonexistent));
    assert.ok(!samePath(path.join(realRoot, 'absent.html.other'), nonexistent));
  });

  assert.ok(samePath('c:/Users/Runner/Cindy.exe', 'C:\\users\\runner\\cindy.exe', 'win32'));
  assert.ok(!samePath('c:\\Users\\Runner\\Cindy.exe', 'D:\\Users\\Runner\\Cindy.exe', 'win32'));
});

test('packaged main renderer URL matches verified app.asar entry across platforms, symlinks, and hash routes', async () => {
  await withTemp(async dir => {
    const realBase = path.join(dir, 'desktop package real');
    const aliasBase = path.join(dir, 'desktop package alias');
    const foreignBase = path.join(dir, 'desktop package foreign');
    const foreignAlias = path.join(dir, 'desktop package foreign alias');
    await mkdir(realBase, { recursive: true });
    await mkdir(foreignBase, { recursive: true });
    await symlink(realBase, aliasBase, process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(foreignBase, foreignAlias, process.platform === 'win32' ? 'junction' : 'dir');

    for (const resourcesRel of [
      ['cindy-desktop-0.0.1-darwin-arm64-global', 'Cindy.app', 'Contents', 'Resources'],
      ['cindy-desktop-0.0.1-linux-x64-global', 'resources'],
    ]) {
      const pkgRoot = path.join(realBase, resourcesRel[0]);
      const realResources = path.join(realBase, ...resourcesRel);
      const aliasResources = path.join(aliasBase, ...resourcesRel);
      const foreignResources = path.join(foreignBase, ...resourcesRel);
      const foreignAliasResources = path.join(foreignAlias, ...resourcesRel);
      await mkdir(realResources, { recursive: true });
      await mkdir(foreignResources, { recursive: true });
      await writeFile(path.join(realResources, 'app.asar'), 'asar');
      await writeFile(path.join(foreignResources, 'app.asar'), 'foreign-asar');

      const entryUrl = (baseDir: string, ...segments: string[]) =>
        pathToFileURL(path.join(baseDir, ...segments)).href;
      const realEntry = entryUrl(realResources, 'app.asar', '.vite', 'renderer', 'main_window', 'index.html');
      const aliasEntry = entryUrl(aliasResources, 'app.asar', '.vite', 'renderer', 'main_window', 'index.html');

      assert.ok(isPackagedMainRendererUrl(realEntry, realResources));
      assert.ok(isPackagedMainRendererUrl(realEntry, aliasResources));
      assert.ok(isPackagedMainRendererUrl(aliasEntry, realResources));
      assert.ok(isPackagedMainRendererUrl(`${realEntry}#/`, aliasResources));
      assert.ok(isPackagedMainRendererUrl(`${aliasEntry}#/sessions/42?tab=files`, realResources));

      assert.ok(!isPackagedMainRendererUrl(`${realEntry}?view=voice-input-overlay`, realResources));
      assert.ok(!isPackagedMainRendererUrl(`${realEntry}?view=right-sidebar#/panel`, realResources));
      assert.ok(!isPackagedMainRendererUrl(`${realEntry}?`, realResources));
      assert.ok(!isPackagedMainRendererUrl(entryUrl(pkgRoot, 'main_window', 'index.html'), realResources));
      assert.ok(!isPackagedMainRendererUrl(entryUrl(realResources, '.vite', 'renderer', 'main_window', 'index.html'), realResources));
      assert.ok(!isPackagedMainRendererUrl(entryUrl(realResources, 'app.asar.unpacked', '.vite', 'renderer', 'main_window', 'index.html'), realResources));
      assert.ok(!isPackagedMainRendererUrl(entryUrl(realResources, 'app.asar', '.vite', 'renderer', 'desktop_capture', 'index.html'), realResources));
      assert.ok(!isPackagedMainRendererUrl(entryUrl(realResources, 'app.asar', '.vite', 'renderer', 'main_window', 'index.html.other'), realResources));
      assert.ok(!isPackagedMainRendererUrl(entryUrl(realResources, 'app.asar', 'extra', '.vite', 'renderer', 'main_window', 'index.html'), realResources));
      assert.ok(!isPackagedMainRendererUrl(realEntry.replace('/app.asar/.vite/', '/app.asar//.vite/'), realResources));
      assert.ok(!isPackagedMainRendererUrl(entryUrl(foreignResources, 'app.asar', '.vite', 'renderer', 'main_window', 'index.html'), realResources));
      assert.ok(!isPackagedMainRendererUrl(entryUrl(foreignAliasResources, 'app.asar', '.vite', 'renderer', 'main_window', 'index.html'), realResources));
      assert.ok(!isPackagedMainRendererUrl('http://127.0.0.1:5173/index.html', realResources));
      assert.ok(!isPackagedMainRendererUrl('devtools://devtools/bundled/inspector.html', realResources));
      assert.ok(!isPackagedMainRendererUrl('about:blank', realResources));
      assert.ok(!isPackagedMainRendererUrl('not-a-url', realResources));
      assert.ok(!isPackagedMainRendererUrl(realEntry, ''));
    }
  });

  const winResources = 'D:\\a\\_temp\\desktop package 1\\cindy-desktop-0.0.1-win32-x64-global\\resources';
  const winEntry = 'file:///d:/a/_temp/desktop%20package%201/cindy-desktop-0.0.1-win32-x64-global/Resources/APP.ASAR/.vite/renderer/main_window/index.html';
  assert.ok(isPackagedMainRendererUrl(winEntry, winResources, 'win32'));
  assert.ok(isPackagedMainRendererUrl(`${winEntry}#/sessions/9`, winResources, 'win32'));
  assert.ok(!isPackagedMainRendererUrl(`${winEntry}?view=overlay`, winResources, 'win32'));
  assert.ok(!isPackagedMainRendererUrl('file:///d:/a/_temp/desktop%20package%201/cindy-desktop-0.0.1-win32-x64-global/main_window/index.html', winResources, 'win32'));
  assert.ok(!isPackagedMainRendererUrl('file:///e:/a/_temp/desktop%20package%201/cindy-desktop-0.0.1-win32-x64-global/resources/app.asar/.vite/renderer/main_window/index.html', winResources, 'win32'));
  assert.ok(!isPackagedMainRendererUrl('file:///d:/a/_temp/desktop%20package%201/cindy-desktop-0.0.1-win32-x64-global/resources/app.asar/.vite/renderer/other/index.html', winResources, 'win32'));
});

test('macOS unpacks Desktop under runDir/Applications to satisfy isInApplicationsFolder and still matches app.asar', async () => {
  assert.equal(desktopPackageDest('/tmp/window-run', 'darwin'), '/tmp/window-run/Applications');
  assert.equal(desktopPackageDest('/tmp/window-run', 'linux'), '/tmp/window-run/desktop-package');
  assert.equal(desktopPackageDest('D:\\a\\window-run', 'win32'), 'D:\\a\\window-run\\desktop-package');

  await withTemp(async runDir => {
    const dest = desktopPackageDest(runDir, 'darwin');
    assert.equal(path.dirname(dest), runDir);
    assert.equal(path.basename(dest), 'Applications');
    const appBundle = path.join(dest, 'desktop package 1', 'cindy-desktop-0.0.1-darwin-arm64-global', 'Cindy.app');
    const resources = path.join(appBundle, 'Contents', 'Resources');
    await mkdir(resources, { recursive: true });
    await writeFile(path.join(resources, 'app.asar'), 'asar');
    const resolvedBundle = await realpath(appBundle);
    assert.ok(resolvedBundle.split(path.sep).includes('Applications'));
    const entryUrl = pathToFileURL(path.join(resources, 'app.asar', '.vite', 'renderer', 'main_window', 'index.html')).href;
    assert.ok(isPackagedMainRendererUrl(entryUrl, resources));
    assert.ok(isPackagedMainRendererUrl(`${entryUrl}#/session/1`, resources));
    assert.ok(!isPackagedMainRendererUrl(`${entryUrl}?view=overlay`, resources));
  });
});

test('cleanup deadline grants a bounded grace window after main deadline expiry without shortening active runs', async () => {
  const now = 1_700_000_000_000;
  assert.equal(CLEANUP_GRACE_MS, 30_000);
  assert.equal(cleanupDeadline(now - 5_000, now), now + CLEANUP_GRACE_MS);
  assert.equal(cleanupDeadline(now + 100, now), now + CLEANUP_GRACE_MS);
  assert.equal(cleanupDeadline(now + 120_000, now), now + 120_000);

  const child = spawn(process.execPath, ['-e', "process.send('ready');process.on('message', () => setTimeout(() => process.exit(0), 150))"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  const closed = new Promise<void>(resolve => { child.once('close', () => resolve()); });
  try {
    const [ready] = await once(child, 'message');
    assert.equal(ready, 'ready');
    const expiredDeadline = Date.now() - 10_000;
    const stopDeadline = cleanupDeadline(expiredDeadline);
    let cdpClosed = 0;
    const receipt = await closeAttachedWindow({
      pid: child.pid!,
      child,
      exit,
      closed,
      requestQuit: async () => { child.send('quit'); },
      browser: { close: async () => { cdpClosed++; } },
      quitTimeoutMs: Math.max(1, stopDeadline - Date.now()),
      browserCloseMs: Math.min(DEFAULT_BROWSER_CLOSE_MS, Math.max(2000, stopDeadline - Date.now())),
    });
    assert.deepEqual(receipt, { desktopPid: child.pid!, exited: true });
    assert.equal(cdpClosed, 1);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
});

test('stopHost reports exit code, endpoint presence, and PID liveness on timeout while keeping strict exit assertions', async () => {
  const makeHost = (exitCode: number | null, exit: Promise<number | null>, pid = 4242): HostRun => ({
    child: { exitCode, signalCode: null } as HostRun['child'],
    pid,
    instanceId: 'inst-1',
    baseUrl: 'http://127.0.0.1:1',
    token: 'tok',
    started: 'now',
    exit,
  });

  await assert.rejects(
    stopHost('/tmp/profile', makeHost(null, new Promise(() => {}), 4242), Date.now() + 20, {
      requestStop: async () => ({ stopping: true }),
      readEndpoint: () => null,
      isPidAlive: () => true,
    }),
    (error: unknown) => exitCodeOf(error) === EXIT.deadline &&
      /Timed out waiting for the Host to exit \(exitCode=null signal=null endpointPresent=false pid=4242 pidAlive=true\)/.test(String(error)),
  );

  await assert.rejects(
    stopHost('/tmp/profile', makeHost(0, Promise.resolve(0), 4243), Date.now() + 20, {
      requestStop: async () => ({ stopping: true }),
      readEndpoint: () => ({ pid: 4243, instanceId: 'inst-1', baseUrl: 'http://127.0.0.1:1' }),
      isPidAlive: () => false,
    }),
    (error: unknown) => exitCodeOf(error) === EXIT.deadline &&
      /Timed out waiting for the Host endpoint to be released \(exitCode=0 signal=null endpointPresent=true pid=4243 pidAlive=false\)/.test(String(error)),
  );

  await assert.rejects(
    stopHost('/tmp/profile', makeHost(null, new Promise(() => {}), 4244), Date.now() + 20, {
      requestStop: async () => null,
      readEndpoint: () => null,
      isPidAlive: () => true,
    }),
    (error: unknown) => exitCodeOf(error) === EXIT.cleanup &&
      /Host refused the managed stop \(exitCode=null signal=null endpointPresent=false pid=4244 pidAlive=true\)/.test(String(error)),
  );

  await assert.rejects(
    stopHost('/tmp/profile', makeHost(1, Promise.resolve(1), 4245), Date.now() + 20, {
      requestStop: async () => ({ stopping: true }),
      readEndpoint: () => null,
      isPidAlive: () => false,
    }),
    (error: unknown) => exitCodeOf(error) === EXIT.cleanup && /Host exited with 1/.test(String(error)),
  );

  await stopHost('/tmp/profile', makeHost(0, Promise.resolve(0), 4246), Date.now() + 200, {
    requestStop: async () => ({ stopping: true }),
    readEndpoint: () => null,
    isPidAlive: () => false,
  });
});

test('desktopLaunchPlatformOptions disables Chromium nested sandbox only on Linux or outer-sandboxed macOS', () => {
  assert.deepEqual(desktopLaunchPlatformOptions('linux', {}), {
    args: ['--password-store=basic', '--no-sandbox'],
    env: {},
  });
  assert.deepEqual(desktopLaunchPlatformOptions('darwin', { CINDY_PACKAGED_ATTACH_OUTER_SANDBOX: '1' }), {
    args: ['--no-sandbox'],
    env: { ELECTRON_DISABLE_SANDBOX: '1' },
  });
  assert.deepEqual(desktopLaunchPlatformOptions('darwin', {}), { args: [], env: {} });
  assert.deepEqual(desktopLaunchPlatformOptions('darwin', { CINDY_PACKAGED_ATTACH_OUTER_SANDBOX: '0' }), { args: [], env: {} });
  assert.deepEqual(desktopLaunchPlatformOptions('win32', { CINDY_PACKAGED_ATTACH_OUTER_SANDBOX: '1' }), { args: [], env: {} });
  assert.deepEqual(desktopLaunchPlatformOptions('win32', {}), { args: [], env: {} });
  const env = isolatedEnv('/h', { PATH: '/bin', CINDY_PACKAGED_ATTACH_OUTER_SANDBOX: '1' });
  assert.equal(env.CINDY_PACKAGED_ATTACH_OUTER_SANDBOX, '1');
});

test('A1 attachment exit formatting includes stage, exit code, and signal while keeping assertion exit code', async () => {
  assert.equal(
    formatDesktopAttachmentExit('cdp', { code: 1, signal: null }),
    'A1 Desktop exited during attachment (cdp, code=1, signal=null)',
  );
  assert.equal(
    formatDesktopAttachmentExit('main-renderer', { code: null, signal: 'SIGKILL' }),
    'A1 Desktop exited during attachment (main-renderer, code=null, signal=SIGKILL)',
  );
  assert.equal(
    formatDesktopAttachmentExit(undefined, { code: 7, signal: null }),
    'A1 Desktop exited during attachment (code=7, signal=null)',
  );

  const pending = new PendingDesktop();
  const child = spawn(process.execPath, ['-e', 'process.exit(7)'], { stdio: 'ignore' });
  await assert.rejects(
    pending.attach(() => child, () => new Promise<never>(() => {})),
    (error: unknown) => exitCodeOf(error) === EXIT.assertion &&
      /A1 Desktop exited during attachment \(code=7, signal=null\)/.test(String(error)),
  );

  const staged = new PendingDesktop();
  const stagedChild = spawn(process.execPath, ['-e', 'process.exit(1)'], { stdio: 'ignore' });
  await assert.rejects(
    staged.attach(() => stagedChild, async proc => {
      const closeInfo = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
        proc.once('close', (code, signal) => resolve({ code, signal })));
      const running = async <T,>(work: Promise<T>) => Promise.race([
        work,
        closeInfo.then(info => {
          throw new assert.AssertionError({ message: formatDesktopAttachmentExit('cdp', info) });
        }),
      ]);
      await running(new Promise<never>(() => {}));
    }),
    (error: unknown) => exitCodeOf(error) === EXIT.assertion &&
      /A1 Desktop exited during attachment \(cdp, code=1, signal=null\)/.test(String(error)),
  );

  const cleanupStaged = new PendingDesktop();
  const cleanupChild = spawn(process.execPath, ['-e', 'process.exit(2)'], { stdio: 'ignore' });
  let releaseCleanup!: () => void;
  const cleanupGate = new Promise<void>(resolve => { releaseCleanup = resolve; });
  try {
    await assert.rejects(
      cleanupStaged.attach(() => cleanupChild, async (proc, setStage) => {
        setStage('main-renderer');
        const closeInfo = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve =>
          proc.once('close', (code, signal) => resolve({ code, signal })));
        try {
          await Promise.race([
            new Promise<never>(() => {}),
            closeInfo.then(info => {
              throw new assert.AssertionError({ message: formatDesktopAttachmentExit('main-renderer', info) });
            }),
          ]);
        } catch (error) {
          await cleanupGate;
          throw error;
        }
      }),
      (error: unknown) => exitCodeOf(error) === EXIT.assertion &&
        /A1 Desktop exited during attachment \(main-renderer, code=2, signal=null\)/.test(String(error)),
    );
  } finally {
    releaseCleanup();
  }
});

test('desktop window evidence parsing records whitelisted lifecycle signals and never leaks raw logs or secrets', () => {
  const baseUrl = 'http://127.0.0.1:43210';
  const clean = parseDesktopWindowEvidence(
    [
      'client mode: delegating to http://127.0.0.1:43210',
      'staying on the pinned instance',
      'milestone main-window-created t+420ms',
      'webview guest render-process-gone (isolated, no shutdown): reason=crashed exitCode=1',
      'before-quit received',
    ].join('\n'),
    '',
    baseUrl,
  );
  assert.deepEqual(clean, {
    attached: true,
    refused: true,
    localWriter: false,
    mainWindowCreated: true,
    renderProcessGone: false,
    renderProcessGoneReason: 'none',
    uncaughtException: false,
    beforeQuit: true,
    singleInstanceRejected: false,
    moveToApplicationsFailed: false,
    authRecoveryRelaunch: false,
    sandboxApplyDenied: false,
  });
  const cleanText = formatDesktopWindowEvidence(clean);
  assert.equal(cleanText.split('\n')[0], 'attached=true pinnedRefusal=true localWriter=false');
  assert.ok(cleanText.includes('mainWindowCreated=true renderProcessGone=false renderProcessGoneReason=none'));

  const redactedMarker = 'fixture-redacted-marker-9876543210';
  const fixturePath = '/var/example/fixture-private/state.json';
  const failed = parseDesktopWindowEvidence(
    [
      `client mode: delegating to ${baseUrl} token=${redactedMarker}`,
      `milestone main-window-created t+510ms path=${fixturePath}`,
      `render-process-gone: reason=crashed exitCode=11 detail=${redactedMarker}`,
      `uncaughtException — shutting down ${redactedMarker}`,
      'before-quit received',
      `SINGLE_INSTANCE_OWNED ${fixturePath}`,
      `[main] moveToApplicationsFolder failed: ${fixturePath}`,
      `[auth-credential-recovery] relaunching ${redactedMarker}`,
    ].join('\n'),
    `sandbox-exec: sandbox_apply: Operation not permitted ${fixturePath} ${redactedMarker}`,
    baseUrl,
  );
  assert.deepEqual(failed, {
    attached: true,
    refused: false,
    localWriter: false,
    mainWindowCreated: true,
    renderProcessGone: true,
    renderProcessGoneReason: 'crashed',
    uncaughtException: true,
    beforeQuit: true,
    singleInstanceRejected: true,
    moveToApplicationsFailed: true,
    authRecoveryRelaunch: true,
    sandboxApplyDenied: true,
  });
  const failedText = formatDesktopWindowEvidence(failed);
  assert.ok(!failedText.includes(redactedMarker));
  assert.ok(!failedText.includes(fixturePath));
  assert.ok(failedText.includes('renderProcessGone=true renderProcessGoneReason=crashed'));
  assert.ok(failedText.includes('sandboxApplyDenied=true'));

  const unknownReason = parseDesktopWindowEvidence(
    `render-process-gone: reason=${redactedMarker} exitCode=1`,
    '',
    baseUrl,
  );
  assert.equal(unknownReason.renderProcessGone, true);
  assert.equal(unknownReason.renderProcessGoneReason, 'unknown');
  assert.ok(!formatDesktopWindowEvidence(unknownReason).includes(redactedMarker));
});

test('an early EOF on the stale subscription cannot authorize the private terminal trigger', async () => {
  const packet = 'id: 31\ndata: {"type":"session_changed","sessionId":"s","patch":{"title":"marker"}}\n\n';
  const current = { text: packet, ended: false, failed: false };
  let creates = 0;
  const trigger = (stale: typeof current) => triggerPrivateTerminal(current, stale, 's', 'marker', Date.now() - 1,
    async () => { creates++; });
  for (const stale of [{ text: ': connected\n\n', ended: true }, { text: packet, ended: true },
    { text: packet.slice(0, -1) }, { text: packet.replace('marker', 'older') }, { text: packet.replace('31', '32') }]) {
    await assert.rejects(trigger({ ...current, ...stale }), /A8|public marker/);
  }
  assert.equal(creates, 0);
  assert.equal(await trigger({ ...current }), 31);
  assert.equal(creates, 1);
});

test('a spawned child is reaped before a failed attachment returns', { timeout: 10000 }, async () => {
  const pending = new PendingDesktop();
  let child: ReturnType<typeof spawn> | undefined;
  let closed = false;
  try {
    await assert.rejects(pending.attach(() => {
      child = spawn(process.execPath, ['-e', "process.send('ready');process.on('message', () => {})"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
      child.once('close', () => { closed = true; });
      return child;
    }, async proc => {
      const [ready] = await once(proc, 'message');
      assert.equal(ready, 'ready');
      throw new Error('attachment refused');
    }), /attachment refused/);
    assert.equal(closed, true, 'failed attachment left its child running');
    await pending.reap();
  } finally {
    if (child && !closed) {
      const exited = once(child, 'close');
      child.kill('SIGKILL');
      await exited;
    }
  }
});

test('stop reaps the pending child even while attachment is waiting', { timeout: 10000 }, async () => {
  const pending = new PendingDesktop();
  const child = spawn(process.execPath, ['-e', "process.send('ready');process.on('message', () => {})"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const ready = once(child, 'message');
  const closed = once(child, 'close');
  try {
    const attaching = pending.attach(() => child, () => new Promise<never>(() => {}));
    const rejected = assert.rejects(attaching, /exited during attachment/);
    await ready;
    await pending.stop();
    await rejected;
    assert.ok(child.signalCode !== null || child.exitCode !== null);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
});

function isPidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

test('closing an attached window reaps the child and releases CDP when quit IPC rejects', { timeout: 10000 }, async () => {
  const pending = new PendingDesktop();
  const child = spawn(process.execPath, ['-e', "process.send('ready');process.on('message', () => {})"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let closed = false;
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => { closed = true; resolve(code); });
  });
  let cdpClosed = 0;
  let cleanExitCalled = 0;
  try {
    const attached = await pending.attach(() => child, async proc => {
      const [ready] = await once(proc, 'message');
      assert.equal(ready, 'ready');
      return {
        close: () => closeAttachedWindow({
          pid: proc.pid!,
          child: proc,
          exit,
          requestQuit: () => Promise.reject(new Error('windowClose IPC rejected')),
          browser: { close: async () => { cdpClosed++; } },
          quitTimeoutMs: 5000,
          reapTimeouts: { termMs: 1000, killMs: 2000 },
          browserCloseMs: 500,
          onCleanExit: async () => { cleanExitCalled++; },
        }),
      };
    });
    await assert.rejects(attached.close(), /windowClose IPC rejected/);
    assert.equal(closed, true);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    assert.equal(isPidAlive(child.pid!), false);
    assert.equal(cdpClosed, 1);
    assert.equal(cleanExitCalled, 0);
    await pending.stop();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit.catch(() => {});
  }
});

test('closing an attached window escalates SIGTERM to SIGKILL and bounds CDP close on quit timeout', { timeout: 10000 }, async () => {
  const pending = new PendingDesktop();
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {});process.send('ready');process.on('message', () => {})"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let closed = false;
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => { closed = true; resolve(code); });
  });
  let cdpClosed = 0;
  let cleanExitCalled = 0;
  try {
    const attached = await pending.attach(() => child, async proc => {
      const [ready] = await once(proc, 'message');
      assert.equal(ready, 'ready');
      return {
        close: () => closeAttachedWindow({
          pid: proc.pid!,
          child: proc,
          exit,
          requestQuit: () => new Promise(() => {}),
          browser: { close: () => { cdpClosed++; return new Promise(() => {}); } },
          quitTimeoutMs: 60,
          reapTimeouts: { termMs: 80, killMs: 2000 },
          browserCloseMs: 60,
          onCleanExit: async () => { cleanExitCalled++; },
        }),
      };
    });
    await assert.rejects(attached.close(), (error: unknown) =>
      exitCodeOf(error) === EXIT.cleanup && /did not exit after the quit request/.test(String(error)));
    assert.equal(closed, true);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    if (process.platform !== 'win32') assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(isPidAlive(child.pid!), false);
    assert.equal(cdpClosed, 1);
    assert.equal(cleanExitCalled, 0);
    await pending.stop();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exit.catch(() => {});
  }
});

test('closing an attached window escalates to SIGKILL when a live child emits ERR_IPC_CHANNEL_CLOSED', { timeout: 10000 }, async () => {
  const pending = new PendingDesktop();
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {});process.send('ready');process.disconnect();setInterval(() => {}, 60000)"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  let closedFlag = false;
  const closed = new Promise<void>(resolve => { child.once('close', () => { closedFlag = true; resolve(); }); });
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  exit.catch(() => {});
  let cdpClosed = 0;
  let cleanExitCalled = 0;
  try {
    const attached = await pending.attach(() => child, async proc => {
      const [ready] = await once(proc, 'message');
      assert.equal(ready, 'ready');
      if (proc.connected) await once(proc, 'disconnect');
      return {
        close: () => closeAttachedWindow({
          pid: proc.pid!,
          child: proc,
          exit,
          closed,
          requestQuit: () => new Promise(() => {}),
          browser: { close: async () => { cdpClosed++; } },
          quitTimeoutMs: 500,
          reapTimeouts: { termMs: 80, killMs: 2000 },
          browserCloseMs: 200,
          onCleanExit: async () => { cleanExitCalled++; },
        }),
      };
    });
    child.send('ping');
    await assert.rejects(attached.close(), (error: unknown) =>
      (error as NodeJS.ErrnoException)?.code === 'ERR_IPC_CHANNEL_CLOSED');
    assert.equal(closedFlag, true);
    assert.ok(child.exitCode !== null || child.signalCode !== null);
    if (process.platform !== 'win32') assert.equal(child.signalCode, 'SIGKILL');
    assert.equal(isPidAlive(child.pid!), false);
    assert.equal(cdpClosed, 1);
    assert.equal(cleanExitCalled, 0);
    await pending.stop();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
});

test('closing an attached window waits for quit result after exit code 0 before emitting a receipt', { timeout: 10000 }, async () => {
  const runCase = async (quitError: Error) => {
    const pending = new PendingDesktop();
    const child = spawn(process.execPath, ['-e', "process.send('ready');process.on('message', () => process.exit(0))"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    const exit = new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    const closed = new Promise<void>(resolve => { child.once('close', () => resolve()); });
    exit.catch(() => {});
    let cdpClosed = 0;
    let cleanExitCalled = 0;
    try {
      const attached = await pending.attach(() => child, async proc => {
        const [ready] = await once(proc, 'message');
        assert.equal(ready, 'ready');
        return {
          close: () => closeAttachedWindow({
            pid: proc.pid!,
            child: proc,
            exit,
            closed,
            requestQuit: () => {
              proc.send('exit');
              return closed.then(() => Promise.reject(quitError));
            },
            browser: { close: async () => { cdpClosed++; } },
            quitTimeoutMs: 2000,
            browserCloseMs: 500,
            onCleanExit: async () => { cleanExitCalled++; },
          }),
        };
      });
      const closePromise = attached.close();
      return { closePromise, getCounts: () => ({ cdpClosed, cleanExitCalled, pid: child.pid! }), stop: () => pending.stop(), cleanup: async () => {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await closed;
      } };
    } catch (error) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      throw error;
    }
  };

  const lateOrdinary = await runCase(new Error('late windowClose IPC rejected'));
  try {
    await assert.rejects(lateOrdinary.closePromise, /late windowClose IPC rejected/);
    assert.deepEqual(lateOrdinary.getCounts(), { cdpClosed: 1, cleanExitCalled: 0, pid: lateOrdinary.getCounts().pid });
    await lateOrdinary.stop();
  } finally {
    await lateOrdinary.cleanup();
  }

  const expectedClosed = await runCase(new Error('Target page, context or browser has been closed'));
  try {
    const receipt = await expectedClosed.closePromise;
    assert.deepEqual(receipt, { desktopPid: expectedClosed.getCounts().pid, exited: true });
    assert.deepEqual(expectedClosed.getCounts(), { cdpClosed: 1, cleanExitCalled: 1, pid: expectedClosed.getCounts().pid });
    await expectedClosed.stop();
  } finally {
    await expectedClosed.cleanup();
  }
});

test('browser PID lookup detaches its CDP session on success and error, and CDP close timeout stays bounded', async () => {
  assert.equal(DEFAULT_BROWSER_CLOSE_MS, 35_000);
  let detached = 0;
  const pid = await readBrowserProcessPid({
    newBrowserCDPSession: async () => ({
      send: async () => ({ processInfo: [{ type: 'renderer', id: 10 }, { type: 'browser', id: 42 }] }),
      detach: async () => { detached++; },
    }),
  });
  assert.equal(pid, 42);
  assert.equal(detached, 1);

  let errorDetached = 0;
  await assert.rejects(readBrowserProcessPid({
    newBrowserCDPSession: async () => ({
      send: async () => { throw new Error('cdp probe failed'); },
      detach: async () => { errorDetached++; throw new Error('detach failed'); },
    }),
  }), /cdp probe failed/);
  assert.equal(errorDetached, 1);

  await assert.rejects(closeBrowser({ close: () => new Promise(() => {}) }, 25), (error: unknown) =>
    exitCodeOf(error) === EXIT.cleanup && /Timed out closing Desktop CDP connection/.test(String(error)));
});

test('signed-out macOS reports only A1 and A7 without claiming an A2 handshake', () => {
  assert.deepEqual(windowCoverage(true), {
    passed: ['A1', 'A7'], partial: [], manual: ['A2', 'A3', 'A4', 'A5', 'A6', 'A8', 'A9'],
  });
  assert.deepEqual(windowCoverage(false), {
    passed: ['A1', 'A2', 'A3', 'A4', 'A5', 'A6', 'A7', 'A8', 'A9'], partial: [], manual: [],
  });
});

test('isExpectedHostConnection enforces A2 handshake when signed in and pinned instance state when signed out', () => {
  assert.equal(isExpectedHostConnection({ status: 'connected', connection: 1, reason: 'initial' }, 'inst-1', false), true);
  assert.equal(isExpectedHostConnection({ status: 'connected', connection: 2 }, 'inst-1', false), true);
  assert.equal(isExpectedHostConnection(undefined, 'inst-1', false), false);
  assert.equal(isExpectedHostConnection(null, 'inst-1', false), false);
  assert.equal(isExpectedHostConnection({ status: 'connected', connection: 1, reason: 'legacy' }, 'inst-1', false), false);
  assert.equal(isExpectedHostConnection({ status: 'connected', connection: 0, reason: 'initial' }, 'inst-1', false), false);
  assert.equal(isExpectedHostConnection({ status: 'disconnected', connection: 1, instanceId: 'inst-1' }, 'inst-1', false), false);
  assert.equal(isExpectedHostConnection({ status: 'connecting', connection: 1, instanceId: 'inst-1' }, 'inst-1', false), false);
  assert.equal(isExpectedHostConnection({ status: 'authorization-required', connection: 1, instanceId: 'inst-1' }, 'inst-1', false), false);

  assert.equal(isExpectedHostConnection({ status: 'connecting', connection: 1, instanceId: 'inst-1' }, 'inst-1', true), true);
  assert.equal(isExpectedHostConnection({ status: 'disconnected', connection: 2, instanceId: 'inst-1' }, 'inst-1', true), true);
  assert.equal(isExpectedHostConnection({ status: 'connected', connection: 1, instanceId: 'inst-1' }, 'inst-1', true), true);
  assert.equal(isExpectedHostConnection(undefined, 'inst-1', true), false);
  assert.equal(isExpectedHostConnection(null, 'inst-1', true), false);
  assert.equal(isExpectedHostConnection({ status: 'disconnected', connection: 1, instanceId: 'other' }, 'inst-1', true), false);
  assert.equal(isExpectedHostConnection({ status: 'disconnected', connection: 1 }, 'inst-1', true), false);
  assert.equal(isExpectedHostConnection({ status: 'disconnected', connection: 1, instanceId: '' }, '', true), false);
  assert.equal(isExpectedHostConnection({ status: 'disconnected', connection: 0, instanceId: 'inst-1' }, 'inst-1', true), false);
  assert.equal(isExpectedHostConnection({ status: 'authorization-required', connection: 1, instanceId: 'inst-1' }, 'inst-1', true), false);
});

test('waitForAttachmentStage classifies Playwright wait timeouts as deadline errors with stage context', async () => {
  assert.equal(
    formatDesktopAttachmentExit('preload-ready', { code: 1, signal: null }),
    'A1 Desktop exited during attachment (preload-ready, code=1, signal=null)',
  );
  assert.equal(
    formatDesktopAttachmentExit('host-connection', { code: null, signal: 'SIGTERM' }),
    'A1 Desktop exited during attachment (host-connection, code=null, signal=SIGTERM)',
  );

  let observedTimeout = 0;
  const okValue = await waitForAttachmentStage('preload-ready', 'preload hostClientMode', Date.now() + 5000, async timeout => {
    observedTimeout = timeout;
    return 'ready';
  });
  assert.equal(okValue, 'ready');
  assert.ok(observedTimeout > 0);

  let calledWhenExpired = 0;
  await assert.rejects(
    waitForAttachmentStage('preload-ready', 'preload hostClientMode', Date.now() - 1, async () => {
      calledWhenExpired++;
      return 'late';
    }),
    (error: unknown) => exitCodeOf(error) === EXIT.deadline && /preload-ready/.test(String(error)),
  );
  assert.equal(calledWhenExpired, 0);

  const timeoutByName = new Error('wait timed out');
  timeoutByName.name = 'TimeoutError';
  await assert.rejects(
    waitForAttachmentStage('preload-ready', 'preload hostClientMode', Date.now() + 5000, () => Promise.reject(timeoutByName)),
    (error: unknown) => exitCodeOf(error) === EXIT.deadline && /preload hostClientMode \(preload-ready\)/.test(String(error)),
  );

  await assert.rejects(
    waitForAttachmentStage('host-connection', 'signed-out Host connection state', Date.now() + 5000, () =>
      Promise.reject(new Error('page.waitForFunction: Timeout 490626ms exceeded.'))),
    (error: unknown) => exitCodeOf(error) === EXIT.deadline && /signed-out Host connection state \(host-connection\)/.test(String(error)),
  );

  await assert.rejects(
    waitForAttachmentStage('host-connection', 'signed-out Host connection state', Date.now() + 5000, () =>
      Promise.reject(new Error('Target page, context or browser has been closed'))),
    (error: unknown) => exitCodeOf(error) === EXIT.crash && /Target page/.test(String(error)),
  );
});

test('assertSignedOutEventsRejected verifies 409 owner_runtime_unavailable on GET /events?protocol=2', async () => {
  let replyStatus = 409;
  let replyBody = JSON.stringify({ error: 'owner_runtime_unavailable' });
  let seen: { method?: string; url?: string; auth?: string; instance?: string } = {};
  const server = createServer((req, res) => {
    seen = {
      method: req.method,
      url: req.url,
      auth: req.headers.authorization,
      instance: req.headers['x-cindy-host-instance'] as string | undefined,
    };
    res.writeHead(replyStatus, { 'content-type': 'application/json' }).end(replyBody);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const host = { baseUrl, token: 'tok-signed-out' };
  try {
    await assertSignedOutEventsRejected(host, 'inst-mac', Date.now() + 5000);
    assert.deepEqual(seen, {
      method: 'GET',
      url: '/events?protocol=2',
      auth: 'Bearer tok-signed-out',
      instance: 'inst-mac',
    });

    replyStatus = 200;
    replyBody = JSON.stringify({ ok: true });
    await assert.rejects(assertSignedOutEventsRejected(host, 'inst-mac', Date.now() + 5000), /expected 409/);

    replyStatus = 401;
    replyBody = JSON.stringify({ error: 'unauthorized' });
    await assert.rejects(assertSignedOutEventsRejected(host, 'inst-mac', Date.now() + 5000), /expected 409/);

    replyStatus = 409;
    replyBody = JSON.stringify({ error: 'host_instance_changed' });
    await assert.rejects(assertSignedOutEventsRejected(host, 'inst-mac', Date.now() + 5000), /owner_runtime_unavailable/);

    replyStatus = 409;
    replyBody = 'not-json';
    await assert.rejects(assertSignedOutEventsRejected(host, 'inst-mac', Date.now() + 5000), /owner_runtime_unavailable/);
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

test('writer detection covers transient owner DB sidecars and nested Desktop children', () => {
  checkWriterFiles(['Cookies', 'unrelated.db'], 'cindy');
  for (const suffix of ['', '-wal', '-shm', '-journal'])
    assert.throws(() => checkWriterFiles(['cindy-another-owner.db' + suffix], 'cindy'), /A9/);
  assert.deepEqual(writerDescendants(32, [
    { pid: 3, parent: 1, name: '/bin/node' }, { pid: 10, parent: 41, name: '/bin/node' },
    { pid: 41, parent: 32, name: 'Cindy Helper' }, { pid: 42, parent: 32, name: 'cindy-host.exe' },
    { pid: 99, parent: 1, name: 'protectedd', pathError: 'proc_pidpath(99) failed: ret=0, errno=1 (EPERM)' },
  ]), [42, 10]);
  assert.throws(() => writerDescendants(32, [
    { pid: 32, parent: 1, name: 'Cindy', pathError: 'proc_pidpath(32) failed: ret=0, errno=1 (EPERM)' },
  ]), /A9 target process 32 path unreadable.*EPERM/);
  assert.throws(() => writerDescendants(32, [
    { pid: 32, parent: 1, name: 'Cindy' },
    { pid: 41, parent: 32, name: 'Cindy Helper' },
    { pid: 43, parent: 41, name: 'node', pathError: 'proc_pidpath(43) failed: ret=0, errno=1 (EPERM)' },
  ]), /A9 descendant process 43 path unreadable.*EPERM/);
});

test('POSIX process list parsing drops zombies while preserving live commands with spaces or z', () => {
  assert.deepEqual(parsePosixProcessList([
    'Ss     1     0 systemd',
    'Sl  1001     1 Cindy Helper  ',
    'Z+  1002  1001 node <defunct>',
    'ZN+ 1003  1001 cindy-host',
    'Zs  1004     1 python3',
    'R+  1005  1001 zsh',
    'S   1006  1001 ZipHelper',
    '',
  ].join('\n')), [
    { pid: 1, parent: 0, name: 'systemd' },
    { pid: 1001, parent: 1, name: 'Cindy Helper' },
    { pid: 1005, parent: 1001, name: 'zsh' },
    { pid: 1006, parent: 1001, name: 'ZipHelper' },
  ]);
});

test('an admitted model request stays held until the window exits and Host identity is rechecked', async () => {
  const { completeWhileClosed } = await import('../packaged-attach/window-task-latch.ts');
  let exit!: () => void;
  const closed = new Promise<void>(resolve => { exit = resolve; });
  const calls: string[] = [];
  const before = { hostPid: 9, hostStarted: 'first', hostInstance: 'one' };
  const input = { before, session: 'task', turn: 'first', request: 'request-2',
    close: () => { calls.push('close'); return closed; }, started: () => 'first',
    async control(message: Record<string, string>) {
      calls.push(message.op);
      if (message.op === 'status') return { host: { pid: 9, instanceId: 'one' } };
      if (message.op === 'release') { assert.equal(message.request, 'request-2'); return { released: true }; }
      assert.deepEqual(message, { op: 'wait', event: 'turn-committed', session: 'task', turn: 'first' });
    },
  };
  const pending = completeWhileClosed(input);
  await Promise.resolve();
  assert.deepEqual(calls, ['close']);
  exit();
  await pending;
  assert.deepEqual(calls, ['close', 'status', 'release', 'wait']);
  calls.length = 0;
  await assert.rejects(completeWhileClosed({ ...input, started: () => 'reused' }), /A4/);
  assert.deepEqual(calls, ['close', 'status']);
});

test('the CLI loader imports the complete window driver without starting either application', async () => {
  await promisify(execFile)(process.execPath, ['--import', 'tsx', '--input-type=module', '-e',
    "import {serveDriver} from './scripts/packaged-attach/daemon.mts'; if (typeof serveDriver !== 'function') process.exit(1)"],
  { cwd: fileURLToPath(new URL('../..', import.meta.url)), env: { ...process.env, CINDY_TEST_HEADLESS_ONLY: '1' }, timeout: 20_000 });
});

test('process identity and process tree queries track live Node children and clear after exit', { timeout: 15000 }, async () => {
  const child = spawn(process.execPath, ['-e', "process.send('ready');process.on('message', () => {})"], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
  const closed = new Promise<void>(resolve => { child.once('close', () => resolve()); });
  try {
    const [ready] = await once(child, 'message');
    assert.equal(ready, 'ready');
    const first = readProcessIdentity(child.pid!);
    const second = readProcessIdentity(child.pid!);
    assert.ok(first && second);
    const normalize = (file: string) => process.platform === 'win32' ? realpathSync(file).toLowerCase() : realpathSync(file);
    assert.equal(normalize(first.executable), normalize(process.execPath));
    assert.equal(first.parent, process.pid);
    assert.ok(first.started.length > 0);
    assert.equal(second.started, first.started);
    const rows = listProcesses();
    const row = rows.find(entry => entry.pid === child.pid);
    assert.ok(row && row.parent === process.pid);
    assert.ok(writerDescendants(process.pid, rows).includes(child.pid!));
    const scopedRows = listProcesses(process.pid);
    const scopedRow = scopedRows.find(entry => entry.pid === child.pid);
    assert.ok(scopedRow && scopedRow.parent === process.pid);
    assert.ok(writerDescendants(process.pid, scopedRows).includes(child.pid!));
    assert.equal(readProcessIdentity(999_999_999), null);
    child.kill('SIGKILL');
    await closed;
    assert.equal(readProcessIdentity(child.pid!), null);
    assert.equal(listProcesses().some(entry => entry.pid === child.pid), false);
    assert.equal(listProcesses(process.pid).some(entry => entry.pid === child.pid), false);
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await closed;
  }
});

test('zombie processes are excluded from process identity and process tree queries', { skip: process.platform === 'win32', timeout: 15000 }, async () => {
  const python = process.platform === 'darwin' ? '/usr/bin/python3' : 'python3';
  const script = [
    'import os, sys',
    'r, w = os.pipe()',
    'pid = os.fork()',
    'if pid == 0:',
    '  os.close(r)',
    '  os._exit(0)',
    'os.close(w)',
    'os.read(r, 1)',
    'os.close(r)',
    'print(pid, flush=True)',
    'sys.stdin.read()',
    'os.waitpid(pid, 0)',
  ].join('\n');
  const helper = spawn(python, ['-I', '-c', script], { stdio: ['pipe', 'pipe', 'pipe'] });
  const closed = new Promise<void>(resolve => { helper.once('close', () => resolve()); helper.once('error', () => resolve()); });
  try {
    let stdout = '';
    const zombiePid = await new Promise<number>((resolve, reject) => {
      helper.once('error', reject);
      helper.stdout.setEncoding('utf8');
      helper.stdout.on('data', chunk => {
        stdout += chunk;
        const line = stdout.split('\n')[0]?.trim();
        if (stdout.includes('\n') && line) resolve(Number(line));
      });
    });
    assert.ok(Number.isSafeInteger(zombiePid) && zombiePid > 0);
    assert.ok(readProcessIdentity(helper.pid!));
    await until('zombie status', Date.now() + 3000, () => readProcessIdentity(zombiePid) === null ? true : undefined, 10);
    assert.equal(readProcessIdentity(zombiePid), null);
    assert.equal(listProcesses().some(entry => entry.pid === zombiePid), false);
    assert.ok(readProcessIdentity(helper.pid!));
  } finally {
    helper.stdin.end();
    await closed;
  }
});

test('macOS process identity fails closed on EPERM while process tree includes system and user processes', { skip: process.platform !== 'darwin', timeout: 15000 }, () => {
  if (process.getuid?.() !== 0) {
    assert.throws(() => readProcessIdentity(1), (error: unknown) =>
      (error as NodeJS.ErrnoException)?.code === 'EPERM' && /EPERM/.test(String(error)));
  }
  assert.equal(readProcessIdentity(999_999_999), null);
  assert.equal(readProcessIdentity(0x80000000), null);
  const rows = listProcesses();
  const init = rows.find(entry => entry.pid === 1);
  assert.ok(init && init.parent === 0 && init.name.length > 0);
  const self = rows.find(entry => entry.pid === process.pid);
  assert.ok(self && self.parent === process.ppid && self.name.length > 0 && !self.pathError);
  const scoped = listProcesses(process.pid);
  const scopedSelf = scoped.find(entry => entry.pid === process.pid);
  assert.ok(scopedSelf && scopedSelf.parent === process.ppid && scopedSelf.name === self.name);
  assert.throws(() => listProcesses(0));
  assert.throws(() => listProcesses(-1));
});

test('Windows process resolution uses native koffi results and falls back cleanly when unavailable or denied', () => {
  const nativeIdentity = {
    executable: 'C:\\Program Files\\nodejs\\node.exe',
    parent: 100,
    started: '/Date(1797043075723)/',
  };
  let fallbackCalls = 0;
  const fallbackIdentity = () => {
    fallbackCalls += 1;
    return { executable: 'C:\\Fallback\\node.exe', parent: 200, started: '/Date(1797043075999)/' };
  };

  assert.deepEqual(
    resolveWindowsProcessIdentity(4242, () => ({ status: 'ok', identity: nativeIdentity }), fallbackIdentity),
    nativeIdentity,
  );
  assert.equal(fallbackCalls, 0);

  assert.equal(
    resolveWindowsProcessIdentity(4242, () => ({ status: 'missing' }), fallbackIdentity),
    null,
  );
  assert.equal(fallbackCalls, 0);

  assert.deepEqual(
    resolveWindowsProcessIdentity(4242, () => ({ status: 'fallback' }), fallbackIdentity),
    { executable: 'C:\\Fallback\\node.exe', parent: 200, started: '/Date(1797043075999)/' },
  );
  assert.equal(fallbackCalls, 1);

  assert.deepEqual(
    resolveWindowsProcessIdentity(4242, () => { throw new Error('koffi load failed'); }, fallbackIdentity),
    { executable: 'C:\\Fallback\\node.exe', parent: 200, started: '/Date(1797043075999)/' },
  );
  assert.equal(fallbackCalls, 2);

  let listFallbackCalls = 0;
  const nativeRows = [{ pid: 4242, parent: 100, name: 'node.exe' }];
  const fallbackRows = [{ pid: 4242, parent: 200, name: 'fallback.exe' }];
  const listFallback = () => {
    listFallbackCalls += 1;
    return fallbackRows;
  };

  assert.deepEqual(resolveWindowsProcessList(() => ({ status: 'ok', entries: nativeRows }), listFallback), nativeRows);
  assert.equal(listFallbackCalls, 0);
  assert.deepEqual(resolveWindowsProcessList(() => ({ status: 'fallback' }), listFallback), fallbackRows);
  assert.equal(listFallbackCalls, 1);
  assert.deepEqual(resolveWindowsProcessList(() => { throw new Error('snapshot error'); }, listFallback), fallbackRows);
  assert.equal(listFallbackCalls, 2);
});

test('Windows native koffi probe identifies live processes, misses nonexistent PIDs, and enumerates process entries', { skip: process.platform !== 'win32', timeout: 15000 }, () => {
  const selfResult = readWindowsProcessIdentityNative(process.pid);
  assert.equal(selfResult.status, 'ok');
  assert.equal(realpathSync(selfResult.identity.executable).toLowerCase(), realpathSync(process.execPath).toLowerCase());
  assert.equal(selfResult.identity.parent, process.ppid);
  assert.match(selfResult.identity.started, /^\/Date\(\d+\)\/$/);

  assert.deepEqual(readWindowsProcessIdentityNative(999_999_999), { status: 'missing' });
  assert.deepEqual(readWindowsProcessIdentityNative(0x100000000), { status: 'missing' });

  const listResult = listWindowsProcessesNative();
  assert.equal(listResult.status, 'ok');
  const selfEntry = listResult.entries.find(entry => entry.pid === process.pid);
  assert.ok(selfEntry);
  assert.equal(selfEntry.parent, process.ppid);
  assert.equal(selfEntry.name.toLowerCase(), path.basename(process.execPath).toLowerCase());
});
