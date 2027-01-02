import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { writeTestCindyPackage } from '../../../../../desktop/src/main/cindy-brain/__tests__/cindyPackageFixture.js';
import { getCurrentDbClientSnapshot } from '../../../../../desktop/src/main/localDb/client/current.js';
import { createGhostGateway } from '../../../../../desktop/src/main/mcp-integrations/ghost.js';
import { installedGhostStoragePart } from '../../../../../desktop/src/shared/pluginIdentity.js';
import { resolveHostRegion } from '../../../profile-path.mjs';
import { lifoCleanup } from '../../../test-support/cleanup.mjs';
import { bootContributionHostFixture, type ContributionFixtureState } from '../../../test-support/contribution-execution-peer.js';
import { httpDouble } from './contributionBackend.fixture.js';
import { createContributionSessionGatewayPorts } from './contributionSessionGatewayCore.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const peerScript = path.resolve(here, '../../../test-support/contribution-execution-peer.ts');

export function runPeer(root: string, payload: object): Promise<Record<string, unknown>> {
  const env: NodeJS.ProcessEnv = { CINDY_HOST_APP_DATA_DIR: root };
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TEMP', 'TMP', 'TSX_DISABLE_CACHE', 'CINDY_TEST_HEADLESS_ONLY',
    'CINDY_TEST_SLOW_FS', 'CINDY_TEST_SLOW_FS_SEED', 'CINDY_TEST_SLOW_FS_MIN_MS', 'CINDY_TEST_SLOW_FS_MAX_MS']) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...process.execArgv, peerScript, JSON.stringify(payload)], {
      cwd: path.resolve(here, '../../../..'), env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', chunk => out.push(chunk));
    child.stderr.on('data', chunk => err.push(chunk));
    child.on('error', reject);
    child.on('close', code => {
      const stdout = Buffer.concat(out).toString('utf8').trim();
      if (code !== 0) return reject(new Error(`Peer exited with ${code}: ${Buffer.concat(err).toString('utf8')}`));
      resolve(JSON.parse(stdout.split('\n').filter(Boolean).at(-1) ?? 'null'));
    });
  });
}

type Decision = 'allow' | 'deny';
interface LiveSession {
  permissionMode: string;
  reviewAction?: () => Promise<{ verdict: 'allow' | 'block' | 'ask' }>;
  current: boolean;
  allowed: boolean;
}

export async function createSessionHarness(context: TestContext, options: { routeLimit?: number; otherGhost?: boolean } = {}) {
  const t = lifoCleanup(context);
  const backend = await httpDouble(context);
  const ownerId = 'fixture';
  backend.switchUser(ownerId);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'contrib-session-')));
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
      assert.ok(sample && sample.first.some(ms => ms > 0), 'Expected positive slow-fs delay in parent process');
      context.diagnostic(`parent fs seed=${sample.seed} positive=${sample.first.filter(ms => ms > 0).length} maxMs=${Math.max(...sample.first)}`);
    }
  });
  const state: ContributionFixtureState = {
    held: false, generation: 0, current: true, drained: true,
    afterFetch: async () => {}, beforeReply: async () => {},
  };
  let instanceId = '';
  const sessions = new Map<string, LiveSession>();
  const sessionObjects = new Map<string, { readonly instanceId: string }>();
  const boot = await bootContributionHostFixture({
    root, profile, importSource, tempDir, backendOrigin: backend.origin, ownerId,
    instancePrefix: 'host-session-', execChannel: 'test:contribution-session',
    customFetch: async (url, init) => {
      const response = await fetch(url, init);
      await state.afterFetch(new URL(typeof url === 'string' || url instanceof URL ? url : url.url).pathname);
      return response;
    },
    onManager: async manager => {
      for (const [id, name] of [['sample', 'Sample'], ...(options.otherGhost ? [['other', 'Other']] : [])]) {
        const pkgPath = await writeTestCindyPackage(path.join(root, `${id}.cindy`), {
          schemaVersion: 3, minCindyVersion: '0.1.61', id, name, kind: 'chip',
          version: '1.0.0', entry: 'main.js',
          tools: [{ name: 'echo', description: 'Echo', parameters: { type: 'object' } }],
        }, { 'main.js': 'export default 1;\n' });
        const installed = await manager.install(pkgPath, { namespace: 'local', uiCapabilityApproved: true });
        assert.ok(!('rejection' in installed), JSON.stringify(installed));
        if (id === 'sample') instanceId = installedGhostStoragePart(installed.ghost);
      }
    },
    ...(options.routeLimit ? { routeLimit: options.routeLimit } : {}),
    account: {
      session: id => sessionObjects.get(id),
      accountScoped: id => [...sessions.entries()].some(([key, live]) => key.startsWith(`${id}/`) && live.allowed),
    },
    registerCleanup: t.after, state,
  });
  const database = () => getCurrentDbClientSnapshot()?.client ?? assert.fail('Expected the owner database');

  const decisions: Decision[] = [];
  const confirmations: Array<{ sessionId: string; title?: string; input: Record<string, unknown>; metadata: unknown }> = [];
  let onConfirm: () => void = () => {};
  const { contributionAccountAllowed, ...contributionPorts } = createContributionSessionGatewayPorts(
    () => boot.owners.sessionContribution(), (id, instance) => hostDeps.getLiveSessionGrantState(id, instance));
  const hostDeps = {
    getLiveSessionGrantState(id: string, instance: string) {
      const live = sessions.get(`${id}/${instance}`);
      if (!live) return null;
      return {
        permissionMode: live.permissionMode, remoteHostId: null,
        reviewAction: live.reviewAction,
        isCurrent: () => live.current,
        contributionAccountAllowed: contributionAccountAllowed(id, instance),
      };
    },
    async requestHostPermission(sessionId: string, _instance: string, request: { title?: string; input: Record<string, unknown>; metadata?: unknown }) {
      confirmations.push({ sessionId, title: request.title, input: request.input, metadata: request.metadata });
      onConfirm();
      const behavior = decisions.shift() ?? 'deny';
      return { kind: 'permission', behavior };
    },
  };
  const gateway = createGhostGateway({
    ...contributionPorts,
    getGhostManager: () => boot.plugins.manager,
    t: boot.plugins.authorization.i18n.t,
  } as never);
  function session(sessionId: string, permissionMode = 'default') {
    const sessionInstanceId = `${sessionId}-instance`;
    const live: LiveSession = { permissionMode, current: true, allowed: true };
    sessions.set(`${sessionId}/${sessionInstanceId}`, live);
    sessionObjects.set(sessionId, { instanceId: sessionInstanceId });
    const row = database().exec('INSERT OR IGNORE INTO sessions(id,created_at,updated_at,working_dir) VALUES (?,1,1,?)', [sessionId, root]);
    const deps = gateway.getCindyGhostsMcpDeps({ sessionId, sessionInstanceId, agentKind: 'claude-code', workingDir: root } as never,
      hostDeps as never);
    const call = async (input: Record<string, unknown>) => {
      await row;
      return deps.communityContribution!(input as never) as Promise<Record<string, any>>;
    };
    return {
      live,
      replace: () => sessionObjects.set(sessionId, { instanceId: sessionInstanceId }),
      restrict: () => database().exec('DELETE FROM sessions WHERE id = ?', [sessionId]),
      prepare: (ghostId = 'sample') => call({ action: 'prepare', ghostId, namespace: 'local' }),
      submit: (id: string) => call({ action: 'submit', id }),
      status: (id: string) => call({ action: 'status', id }),
      cancel: (id: string) => call({ action: 'cancel', id }),
      readReviews: (query: Record<string, unknown>) => call({ action: 'read-reviews', query }),
      markReviewRead: (pluginId: string, kind: 'review' | 'reply') => call({ action: 'mark-review-read', pluginId, kind }),
      reply: (reviewRef: string, text: string, anonymous?: boolean) => call({ action: 'reply-to-review', reviewRef, text, ...(anonymous !== undefined ? { anonymous } : {}) }),
      list: (cursor?: string) => call({ action: 'list', ...(cursor ? { cursor } : {}) }),
      detail: (pluginId: string) => call({ action: 'detail', pluginId }),
      submission: (pluginId: string, submissionId: string) => call({ action: 'submission', pluginId, submissionId }),
      cancelReview: (pluginId: string, release: { releaseId: string; sha256: string; revision: string }) =>
        call({ action: 'cancel-review', pluginId, release }),
    };
  }
  async function settled(owner: ReturnType<typeof session>, id: string) {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      const view = await owner.status(id);
      if (view.ok && view.result.stage === 'complete') return view.result;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    assert.fail(`Submission ${id} did not complete in time`);
  }
  async function tempEmpty() {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline && fs.readdirSync(tempDir).length > 0) await new Promise<void>(resolve => setImmediate(resolve));
    assert.deepEqual(fs.readdirSync(tempDir), [], 'Expected no prepared artifact left behind');
  }
  return {
    root, profile, importSource, tempDir, ownerId, backend, state, boot, session, settled, tempEmpty,
    decisions, confirmations, instanceId: () => instanceId,
    onConfirm(run: () => void) { onConfirm = run; },
    commits: () => backend.hits.filter(hit => hit.path.endsWith('/commit')).length,
    prepares: () => backend.hits.filter(hit => hit.path.endsWith('/prepare')).length,
    journal(): string | null {
      const dir = path.join(boot.ownerRoot, 'plugin-contributions');
      const found = fs.existsSync(dir) && fs.readdirSync(dir).find(name => name.startsWith('pending-') && name.endsWith('.v1.json'));
      return found ? path.join(dir, found) : null;
    },
  };
}
