import { test, vi, beforeEach } from 'vitest';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { withCollectionConfiguration, collectionEnvironment } from '../collection-handoff.mjs';
import { withDelivery } from '../suite-deliveries.mjs';

const calls = vi.hoisted(() => ({
  launches: 0,
  closes: 0,
  installs: 0,
  requests: [],
  order: [],
  failInstall: false,
  failCapability: false,
}));
beforeEach(() =>
  Object.assign(calls, {
    launches: 0,
    closes: 0,
    installs: 0,
    requests: [],
    order: [],
    failInstall: false,
    failCapability: false,
  }),
);
vi.mock('./candidate-ui.mjs', () => ({
  runUi: async (options) => {
    if (options.mode === 'open-local') {
      const profile = path.join(options.ownedHome, 'profile');
      await mkdir(profile, { recursive: true });
      calls.order.push('restore');
      await options.prepareProfile({ profile, build: { asarSha256: 'build' } });
      calls.order.push('spawn');
      calls.launches++;
      await withDelivery(
        {
          root: options.base,
          runId: options.id,
          sceneId: options.mode,
          ...options.deliveryOwner,
          kind: 'fixture-real-ui/open-local',
        },
        async () => {
          const env = collectionEnvironment({
            candidateBuild: { asarSha256: 'build' },
            collectionRequired: true,
          });
          const request = JSON.parse(
            await readFile(
              path.join(path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR), 'request.json'),
              'utf8',
            ),
          );
          assert.deepEqual(request.retention, { maxBytes: 2097152, slots: 8 });
          assert.equal(request.collectionPolicy.modules['engine.work'], false);
          assert.equal(request.runId, options.deliveryOwner.runId);
          calls.requests.push(request);
        },
      );
      const fs = await import('node:fs/promises');
      await fs.writeFile(
        path.join(options.base, options.id + '-launch.json'),
        JSON.stringify({
          processIdentity: { processInstanceId: 'os-generation', pid: 123, createdUtc: 'fixture' },
        }),
      );
      await options.onPage({
        profile,
        page: {
          evaluate: async (fn) => {
            const previous = globalThis.window;
            globalThis.window = {
              electronAPI: {
                maker: {
                  getCapabilities: async (kind) => {
                    assert.equal(kind, 'pi');
                    calls.order.push('capabilities');
                    if (calls.failCapability)
                      throw Error("Agent 'pi' is not registered (available: claude-code, codex)");
                    return { availableModels: [] };
                  },
                },
              },
            };
            try {
              return await fn();
            } finally {
              globalThis.window = previous;
            }
          },
        },
      });
      return { opened: true };
    }
    if(options.mode==='open'){
      calls.launches++;calls.order.push('warm-spawn');
      await writeFile(path.join(options.base,options.id+'-launch.json'),JSON.stringify({processIdentity:{processInstanceId:'warm-os-generation',pid:124,createdUtc:'warm-fixture'}}));
      return {opened:true,loginVisible:false};
    }
    assert.equal(options.mode, 'close');
    calls.closes++;
    const launch=JSON.parse(await readFile(path.join(options.base,options.id+'-launch.json'),'utf8'));
    return { exited: true, ...launch.processIdentity };
  },
}));
vi.mock('../suite-package.mjs', () => ({
  installPinnedRuntime: async (profile, kind) => {
    assert.equal(kind, 'pi');
    calls.order.push('install');
    calls.installs++;
    if (calls.failInstall) {
      await writeFile(path.join(profile, 'partial-install-fixture'), 'preserve');
      throw Error('fixture-private-install-error');
    }
    return { kind: 'pi', version: 'fixture' };
  },
}));
import { ensureLocalWorkloadCandidate, localWorkloadFailure } from './engine-workload-local.mjs';

// Launcher seam only; real package/client proof remains separately required.
test('A and B share one candidate launch and serialized final close after owner release', async () => {
  const base = await realpath(tmpdir()),
    dir = await mkdtemp(path.join(base, 'cindy-shared-local-'));
  const ctx = {
    out: dir,
    runId: 'run',
    workloadIsolatedClient: true,
    'test-profile': 'accepted-fixture',
    'package-build': 'build-fixture',
    candidateBuild: { asarSha256: 'build' },
    collectionRetention: { maxBytes: 2097152, slots: 8 },
    collectionConfig: { enabled: true, modules: { 'engine.work': false } },
    workloadProfileProvenance: { kind: 'anonymous', validated: true, candidateBuildHash: 'build' },
  };
  const input = {
    ctx,
    root: dir,
    scene: { id: 'desktop-entry' },
    workload: {
      config: {
        adapter: 'candidate',
        dataset: { engine: { providerBoundary: 'synthetic-loopback' } },
      },
    },
  };
  return withCollectionConfiguration(ctx, async () => {
    try {
      const first = await ensureLocalWorkloadCandidate(input);
      const second = await ensureLocalWorkloadCandidate({
        ...input,
        scene: { id: 'engine-project' },
      });
      assert.equal(first, second);
      assert.equal(ctx.accountOptions, first);
      assert.equal(first.collectionRetention, undefined);
      assert.equal(first.collectionConfig, undefined);
      assert.equal(calls.requests.length, 1);
      assert.equal(calls.launches, 1);
      assert.equal(calls.installs, 1);
      assert.deepEqual(calls.order, ['restore', 'install', 'spawn', 'capabilities']);
      const restart=await ctx.replaceWorkloadCandidate({sceneId:'desktop-entry'});
      assert.equal(restart.closed.processInstanceId,'os-generation');
      assert.equal(restart.closed.exited,true);
      assert.notEqual(restart.options.id,first.id);
      assert.equal(restart.options.ownedHome,first.ownedHome);
      assert.equal(ctx.accountOptions,restart.options);
      assert.equal(await ensureLocalWorkloadCandidate(input),restart.options);
      assert.equal(calls.launches,2);
      assert.equal(calls.installs,1);
      assert.equal(calls.closes,1);
      let release;
      const pending = new Promise((resolve) => {
        release = resolve;
      });
      ctx.workloadLocalCandidate.ownerCleanups = [() => pending];
      const a = ctx.closeAccount(),
        b = ctx.closeAccount();
      assert.equal(a, b);
      await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(calls.closes, 1);
      release({ confirmed: true });
      const receipt = await a;
      assert.equal(calls.closes, 2);
      assert.equal(receipt.confirmed, true);
      assert.equal(receipt.exited, true);
      assert.equal(receipt.processInstanceId, 'warm-os-generation');
      const raw = JSON.parse(await readFile(receipt.files[0].file, 'utf8'));
      assert.equal(raw.runId, receipt.runId);
      assert.equal(raw.ownerId, receipt.ownerId);
      assert.equal(raw.processInstanceId, receipt.processInstanceId);
      assert.equal(raw.released, true);
      assert.equal(receipt.evidenceRefs[0].confirmation.kind, 'os-exit');
    } finally {
      assert.equal(path.dirname(await realpath(dir)), base);
      await rm(dir, { recursive: true });
    }
  });
});

test('failed preparation never spawns, preserves partial files, and capability failure is distinct', async () => {
  const base = await realpath(tmpdir());
  for (const boundary of ['install', 'capabilities']) {
    const dir = await mkdtemp(path.join(base, 'cindy-local-prepare-'));
    Object.assign(calls, {
      launches: 0,
      closes: 0,
      installs: 0,
      requests: [],
      order: [],
      failInstall: boundary === 'install',
      failCapability: boundary === 'capabilities',
    });
    const ctx = {
      out: dir,
      runId: 'run',
      workloadIsolatedClient: true,
      'test-profile': 'fixture',
      'package-build': 'fixture',
      candidateBuild: { asarSha256: 'build' },
      collectionRetention: { maxBytes: 2097152, slots: 8 },
      collectionConfig: { enabled: true, modules: { 'engine.work': false } },
      workloadProfileProvenance: {
        kind: 'anonymous',
        validated: true,
        candidateBuildHash: 'build',
      },
    };
    try {
      await withCollectionConfiguration(ctx, async () => {
        await assert.rejects(
          ensureLocalWorkloadCandidate({
            ctx,
            root: dir,
            scene: { id: 'entry' },
            workload: {
              config: {
                adapter: 'candidate',
                dataset: { engine: { providerBoundary: 'synthetic-loopback' } },
              },
            },
          }),
        );
        const { options } = ctx.workloadLocalCandidate;
        const name = boundary === 'install' ? 'runtime-prepare' : 'runtime-capabilities';
        const rawText = await readFile(
          path.join(options.base, options.id + '-' + name + '-failure.json'),
          'utf8',
        );
        const failure = JSON.parse(rawText);
        assert.equal(failure.stage, name);
        assert.equal(failure.rawTextRetained, false);
        assert(!rawText.includes('fixture-private-install-error'));
        assert.equal(calls.launches, boundary === 'install' ? 0 : 1);
        const cleanup = await ctx.closeAccount();
        assert.equal(cleanup.confirmed, true);
        if (boundary === 'install') {
          assert.deepEqual(calls.order, ['restore', 'install']);
          assert.equal(cleanup.disposition, 'not-started');
          assert.equal(cleanup.exited, false);
          assert.equal(cleanup.processInstanceId, null);
          assert.equal(calls.closes, 0);
          assert.equal(
            await readFile(path.join(options.ownedHome, 'profile/partial-install-fixture'), 'utf8'),
            'preserve',
          );
        } else {
          assert.equal(failure.reason, 'pi-agent-unregistered');
          assert.equal(cleanup.exited, true);
          assert.equal(calls.closes, 1);
        }
      });
    } finally {
      assert.equal(path.dirname(await realpath(dir)), base);
      await rm(dir, { recursive: true });
    }
  }
  assert.equal(localWorkloadFailure(Error('fixture'), 'session-create').stage, 'session-create');
  assert.equal(localWorkloadFailure(Error('fixture'), 'session-send').stage, 'session-send');
});
