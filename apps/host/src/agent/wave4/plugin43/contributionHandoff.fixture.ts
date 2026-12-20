import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import { getActiveAppSession } from '../../../../../desktop/src/main/appSessionState.js';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { runDeviceLinkInvokeContext } from '../../../../../desktop/src/main/device-link/invoke-context.js';
import { createGhostGateway } from '../../../../../desktop/src/main/mcp-integrations/ghost.js';
import { ghostInstallApprovalToken } from '../../../../../desktop/src/shared/ghost.js';
import { createContributionHandoffClient } from '../../../../../desktop/src/main/plugin-contributions/contributionHandoffClientCore.js';
import {
  contributionAccountDigest,
  contributionProfileDigest,
} from '../../../../../desktop/src/main/plugin-contributions/contributionHandoffProofCore.js';
import { createContributionWriterHandoff } from '../../../../../desktop/src/main/plugin-contributions/contributionWriterHandoffCore.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { createHostRemotePluginManagement } from '../../../plugins/remote-management.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { liveDevicePublication, liveSessionContribution } from '../../../assembly/wave4-contribution-live.js';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { bootContributionHostFixture, type ContributionFixtureState } from '../../../test-support/contribution-execution-peer.js';
import { httpDouble } from './contributionBackend.fixture.js';
import { createContributionSessionGatewayPorts } from './contributionSessionGatewayCore.js';

export const WINDOW_ATTACH = ['managed', 'standalone'] as const;
export type WindowAttach = typeof WINDOW_ATTACH[number];

export function attached(name: string, body: (t: TestContext, windowAttach: WindowAttach) => Promise<void>) {
  for (const windowAttach of WINDOW_ATTACH) {
    test(`${name} (${windowAttach === 'managed' ? 'window key from launch' : 'window key bound after a standalone start'})`, t => body(t, windowAttach));
  }
}

export async function createHandoffHarness(context: TestContext,
  options: { publicExecution?: boolean; windowAttach?: WindowAttach } = {}) {
  const t = lifoCleanup(context);
  const trace = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
  trace?.first.splice(0);
  const backend = await httpDouble(context);
  backend.switchUser('fixture');
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'contrib-handoff-')));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true }));
  const tempDir = path.join(root, 'temp');
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const importSource = path.join(root, 'prior');
  for (const dir of [tempDir, profile, importSource]) fs.mkdirSync(dir, { recursive: true });
  const priorAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (priorAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = priorAppData;
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { seed: number; first: number[] } | undefined;
      assert.ok(sample && sample.first.some(ms => ms > 0), 'Expected positive slow-fs delay');
      context.diagnostic(`slow-fs seed=${sample.seed} positive=${sample.first.filter(ms => ms > 0).length} maxMs=${Math.max(...sample.first)}`);
    }
  });

  const state: ContributionFixtureState = {
    held: false, generation: 0, current: true, drained: true,
    afterFetch: async () => {}, beforeReply: async () => {},
  };
  let instanceId = '';
  const boot = await bootContributionHostFixture({
    root, profile, importSource, tempDir, backendOrigin: backend.origin, ownerId: 'fixture',
    instancePrefix: 'host-handoff-', execChannel: 'test:contribution-exec', windowHandoff: true,
    publicExecution: options.publicExecution, windowAttach: options.windowAttach,
    customFetch: async (url, init) => {
      const parsed = new URL(typeof url === 'string' || url instanceof URL ? url : url.url);
      assert.equal(parsed.origin, backend.origin);
      const response = await fetch(url, init);
      await state.afterFetch(parsed.pathname);
      return response;
    },
    onManager: async manager => {
      const pkgPath = await writeTestCindyPackage(path.join(root, 'sample.cindy'), {
        schemaVersion: 3, minCindyVersion: '0.1.61', id: 'sample', name: 'Sample', kind: 'chip',
        version: '1.0.0', entry: 'main.js',
        tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
      }, { 'main.js': 'export default 1;\n' });
      const installed = await manager.install(pkgPath, { namespace: 'local', uiCapabilityApproved: true });
      assert.ok(!('rejection' in installed), JSON.stringify(installed));
      instanceId = installedGhostStoragePart(installed.ghost);
    },
    registerCleanup: t.after, state,
  });

  let user = 'fixture';
  const accountKey = () => {
    const session = getActiveAppSession();
    return JSON.stringify([session.mode, session.dataOwnerId, 'global', user]);
  };
  const journal = () => path.join(boot.ownerRoot, 'plugin-contributions',
    `pending-${contributionAccountDigest(accountKey())}.v1.json`);
  const markerFile = path.join(root, 'desktop', 'plugin-contributions', 'writer-handoff.v1.json');
  const desktopWriters = () => createContributionWriterHandoff({
    markerFile: () => markerFile, journalFile: journal, now: () => Date.now(), randomId: () => randomUUID(),
  });
  const writers = desktopWriters();
  const client = createContributionHandoffClient({
    writers,
    account: () => ({ accountDigest: contributionAccountDigest(accountKey()), profile: contributionProfileDigest(boot.ownerRoot) }),
  });

  async function openWindow() {
    const win = await boot.openWindow();
    const call = async (channel: string, arg?: unknown) => {
      const reply = await win.handoff(channel, arg);
      if (reply.status !== 200) throw Object.assign(new Error(JSON.stringify(reply.body)), { code: reply.body?.code ?? reply.status });
      return reply.body.result;
    };
    const window = win.binding?.contributionHandoff;
    assert.ok(window, 'Expected the original window to carry its contribution handoff');
    return { ...win, call, window };
  }

  async function waitTempEmpty() {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (fs.readdirSync(tempDir).length === 0) return;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.deepEqual(fs.readdirSync(tempDir), [], 'Expected tempDir empty');
  }

  const live = { permissionMode: 'bypassPermissions', remoteHostId: null, isCurrent: () => true, contributionAccountAllowed: async () => true };
  const gateway = createGhostGateway({
    ...createContributionSessionGatewayPorts(liveSessionContribution, () => live),
    getGhostManager: () => boot.plugins.manager,
    t: boot.plugins.authorization.i18n.t,
  } as never);
  const task = gateway.getCindyGhostsMcpDeps({ sessionId: 'task', sessionInstanceId: 'task-instance', agentKind: 'claude-code', workingDir: root } as never,
    { getLiveSessionGrantState: () => live } as never);
  const ai = (input: Record<string, unknown>) => task.communityContribution!(input as never) as Promise<Record<string, any>>;
  const linkUp = () => () => true;
  const management = createHostRemotePluginManagement({
    runtime: boot.plugins, capture: linkUp, captureLink: linkUp, captureReceipt: linkUp,
    publication: liveDevicePublication,
  });
  async function phone(actionId: string, input: Record<string, unknown>, target?: string) {
    const request = { collectionId: 'plugins', actionId, input,
      ...(target ? { resourceRef: { collectionId: 'plugins', kind: 'plugin', id: target } } : {}) };
    const response = await runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel: REMOTE_RESOURCE_INVOKE_CHANNEL },
      () => management.provider.invoke!({ controllerDeviceId: 'phone' }, request as never));
    return response.result as Record<string, any>;
  }
  const phonePrepare = () => {
    const ghost = boot.plugins.getGhost(instanceId)!;
    return phone('management:publish-prepare', {
      expectedInstalledApproval: ghostInstallApprovalToken(ghost.approval), expectedVersion: ghost.manifest.version,
    }, instanceId);
  };

  return {
    root, backend, ai, phone, phonePrepare, state, boot, writers, client, markerFile, journal, tempDir, desktopWriters, openWindow, waitTempEmpty,
    desktop: () => boot.openDesktopWindow(client),
    get instanceId() { return instanceId; },
    switchAccount(next: string) { user = next; boot.auth.switchAccount(next); },
    sealed: () => assert.throws(() => writers.enter(), /moved to the execution Host/),
    open: () => writers.enter()(),
  };
}
