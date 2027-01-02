import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { createHostAutoReview } from './auto-review.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createSchedulePreRunCommands } from '../../../desktop/src/main/maker-ipc/schedulePreRunCommandsCore.ts';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon, executePreRunHook } from '../../../desktop/src/main/scheduler-host/pre-run-hook.js';
import { getModelAccessCredentialsStore } from '../../../desktop/src/main/model-access/credentialsStore.ts';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.ts';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const native = new URL('../../../desktop/native/', import.meta.url);
if (process.platform === 'win32') {
  configurePreRunWindowsJobAddon(fileURLToPath(new URL(`windows-process-job/dist/${process.arch}/cindy-windows-process-job.node`, native)));
} else {
  configurePreRunPosixLauncher(fileURLToPath(new URL(`posix-scope-launcher/dist/${process.platform}-${process.arch}/cindy-posix-scope-launcher`, native)));
}

const TIMEOUT_MS = 120_000;
const SLOW_FS = Symbol.for('cindy.testSlowFs');
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const SCRIPT = "console.log(JSON.stringify({ checked: true }));\nprocess.exit(0);\n";

async function fixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-pre-run-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const project = path.join(root, 'project');
  fs.mkdirSync(profile);
  fs.mkdirSync(project);
  configureHostOwner({ userDataDir: profile, ownerId: 'pre-run-owner' });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));

  const requests = [];
  let beforeReply = () => {};
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ path: req.url, model: body ? JSON.parse(body).model : null });
      beforeReply();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Here it is:\n```js\n' + SCRIPT + '```\n' } }] }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  getModelAccessCredentialsStore().setServerCredentials(url);
  const chain = ownerScopedUserDataPath('auxiliary-model-settings.json');
  fs.mkdirSync(path.dirname(chain), { recursive: true });
  fs.writeFileSync(chain, JSON.stringify({ models: ['litellm-deepseek-v4-flash'] }));

  const maker = { listAvailableAgents: () => [] };
  const review = createHostAutoReview({
    userDataDir: profile, getMaker: () => maker, gateway: { credential: 'fake-gateway-key', endpoint: url },
    providerConfig: {
      grok: { getGrokAccessToken: async () => { throw new Error('no SuperGrok login'); }, getGrokOAuthCredentialGeneration: () => 0 },
      oauth: { readCachedGenericOAuthAccessToken: () => null },
      readKey: () => null,
    },
    bridge: () => null,
    logger: silent,
  });
  const state = { revoked: false };
  const assertCurrent = () => { if (state.revoked) throwIpcError('PRECONDITION_FAILED', 'Original writer revoked'); };
  const commands = createSchedulePreRunCommands({
    getMaker: () => maker,
    resolveSessionWorkDir: async () => undefined,
    getSessionProvider: () => null,
    listProviders: async () => [],
    fallbackDir: () => path.join(profile, 'schedule-hooks'),
    logger: silent,
    pluginSkillProjection: () => undefined,
    executePreRunHook,
    requestText: (target, prompt, options) => review.oneShot.requestUtilityText(target, prompt, options),
  }, assertCurrent);
  const generatedDir = path.join(project, 'scripts', 'schedule-checks');
  const generated = () => fs.existsSync(generatedDir) ? fs.readdirSync(generatedDir) : [];
  return {
    project, profile, state, commands, requests, generated, generatedDir,
    onReply(fn) { beforeReply = fn; },
  };
}

test('the Host generates, installs and self-tests a pre-run check through its own one-shot model route', { timeout: TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await fixture(t);
  const result = await f.commands.generate(undefined, { description: 'check the build', scheduleName: 'nightly', workingDir: f.project });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(path.dirname(result.filePath), f.generatedDir);
  assert.equal(fs.readFileSync(result.filePath, 'utf8'), SCRIPT);
  assert.equal(result.content, SCRIPT.trimEnd());
  assert.match(path.basename(result.filePath), /^nightly[\w-]*\.mjs$/);
  assert.ok(result.command.startsWith('node ') && result.command.includes(result.filePath), result.command);
  assert.equal(result.test.status, 'passed');
  assert.equal(result.test.exitCode, 0);
  assert.match(result.test.stdout, /"checked":true/);
  assert.deepEqual(f.requests.map(r => [r.path, r.model]), [['/v1/chat/completions', 'deepseek/deepseek-v4-flash']]);
  const slow = globalThis[SLOW_FS];
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(slow?.first.some(delay => delay > 0));
    t.diagnostic(`slow fs seed=${slow?.seed} first delays ms=${slow?.first.slice(0, 8).join(',')}`);
  }
});

test('a writer revoked while the Host model request is in flight writes no script and starts no self-test', { timeout: TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await fixture(t);
  f.onReply(() => { f.state.revoked = true; });
  await assert.rejects(
    f.commands.generate(undefined, { description: 'check the build', scheduleName: 'nightly', workingDir: f.project }),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.requests.length, 1);
  assert.deepEqual(f.generated(), []);
});

test('a writer revoked before the request reaches no model and writes nothing', { timeout: TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const f = await fixture(t);
  f.state.revoked = true;
  await assert.rejects(
    f.commands.generate(undefined, { description: 'check the build', workingDir: f.project }),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(f.requests.length, 0);
  assert.deepEqual(f.generated(), []);
});
