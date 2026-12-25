import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureAppDataDir, configureUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { createSetupApplyFence } from '../../../../desktop/src/main/setup-migration/setupApplyWriterCore.js';
import { captureSetupExecution } from '../../../../desktop/src/main/setup-migration/setupExecutionCore.js';
import { createSetupWindowHandoff } from '../../../../desktop/src/main/setup-migration/setupWindowHandoffCore.js';
import { createSetupTransferCancelledError } from '../../../../desktop/src/main/setup-migration/transfer.js';
import { runSetupHostExecution } from './setupHostExecutionCore.js';
import { withLock } from '../../../../desktop/src/main/skillhub/registry/lock.js';
import { addInstall } from '../../../../desktop/src/main/skillhub/registry/registryService.js';

test('setup registry rechecks a queued migration and retains an unacknowledged publication across owners of the writer lock', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-registry-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureAppDataDir(root);
  configureUserDataDir(root);
  const file = path.join(root, 'skillhub', 'manifests', 'sample.json');
  const destination = path.join(root, 'sample');
  const install = { authorId: 'synthetic', version: '1', folderHash: 'test', installedAt: 1, updatedAt: 1 };
  let epoch = 0;
  let writes = 0;
  let elapsed = 0;
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from: string, to: string) => {
    const start = performance.now();
    rename(from, to);
    if (to === file) {
      elapsed = performance.now() - start;
      writes++;
    }
  });
  const attempt = async (source: string, revoke: boolean) => {
    const current = epoch;
    const run = await captureSetupExecution(() => root, () => {});
    await run(source, async () => async finish => {
      if (epoch !== current) throw new Error('connection changed');
      finish?.();
    }, async execution => {
      await execution.effect('skill:sample', async writer => {
        const release = Promise.withResolvers<void>();
        const prior = withLock('sample', () => release.promise);
        const queued = addInstall('sample', destination, install, {
          check: writer.assertCurrent, beforePublish: writer.check,
        });
        if (revoke) epoch++;
        release.resolve();
        await prior;
        await queued;
        throw new Error('receipt lost');
      });
    });
  };
  await assert.rejects(attempt('old', true), { code: 'SETUP_PLAN_EXPIRED' });
  assert.equal(writes, 0);
  assert.equal(fs.existsSync(file), false);
  await assert.rejects(attempt('peer', false), /receipt lost/);
  assert.equal(writes, 1);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).installs[destination].version, '1');
  await assert.rejects(attempt('peer', false), { code: 'PRECONDITION_FAILED' });
  assert.equal(writes, 1);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(Reflect.has(rename, Symbol.for('cindy.testSlowFs')));
    assert.ok(elapsed > 0);
    t.diagnostic('setup seed=' + process.env.CINDY_TEST_SLOW_FS_SEED + ' pid=' + process.pid +
      ' sample.json renameMs=' + elapsed.toFixed(3));
  }
});

test('runSetupHostExecution aborts apply signal when Desktop cancels an in-flight approval wait via wait-cancel', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'setup-host-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const binding = { owner: 'owner-a', profile: root, instance: 'host-1', document: 'doc-1' };
  const cancelController = new AbortController();
  const fence = createSetupApplyFence(() => root);
  const handoff = createSetupWindowHandoff({
    fence,
    binding,
    request: {
      planId: 'plan-1',
      deviceId: 'dev-src',
      name: 'Source Mac',
      snapshot: {
        version: 1,
        createdAt: 1,
        platform: 'darwin',
        plugins: [],
        marketSources: [],
        skills: [],
        settings: [],
        rendererPrefs: {},
        mcpServers: [],
        providers: [],
        builtinTools: [],
        access: { remoteControlEnabled: false, keepAwake: false, remoteDesktopEnabled: false },
        hints: { builtinKeys: ['brave'], imChannels: [], sshHostCount: 0 },
        sshHosts: [],
        transfer: 2,
        unavailable: [],
      },
      keys: ['secrets'],
      approvedPlugins: [],
      transferKeys: ['secrets'],
      continues: false,
    },
    deferToDesktop: () => {},
    current: () => {},
    sameRoot: () => {},
    progress: () => {},
    cancelSignal: cancelController.signal,
  });
  const applyStarted = Promise.withResolvers<void>();
  let observedSignal: AbortSignal | undefined;
  const run = runSetupHostExecution({
    root,
    profile: 'profile-1',
    binding,
    planId: 'plan-1',
    senderId: 1,
    source: 'dev-src',
    admission: () => {},
    window: (op, signal) => handoff.answer(op, signal) as Promise<Record<string, unknown>>,
    findSkill: async () => null,
    service: () => ({
      buildPreview: async () => ({
        planId: 'local-plan-1',
        source: { deviceId: 'dev-src', name: 'Source Mac', platform: 'darwin' },
        createdAt: 1,
        plugins: [],
        skills: [],
        settings: [],
        rendererPrefs: null,
        providers: [],
        mcpServers: [],
        builtinTools: [],
        access: [],
        secrets: { key: 'secrets', state: 'ready', items: [{ kind: 'builtin', ref: 'brave', name: 'Brave' }] },
        sshHosts: [],
        checklist: [],
        unavailable: [],
      }),
      apply: async (_request, _senderId, _prompt, _emit, _continuation, signal) => {
        observedSignal = signal;
        applyStarted.resolve();
        await new Promise<void>((resolve) => {
          if (signal?.aborted) resolve();
          else signal?.addEventListener('abort', () => resolve(), { once: true });
        });
        throw createSetupTransferCancelledError(true);
      },
    }),
  });
  await applyStarted.promise;
  assert.equal(observedSignal?.aborted, false);
  cancelController.abort();
  await assert.rejects(run, /SETUP_TRANSFER_CANCELLED/);
  assert.equal(observedSignal?.aborted, true);
});
