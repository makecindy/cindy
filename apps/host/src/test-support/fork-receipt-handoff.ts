import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mock } from 'node:test';
import path from 'node:path';
import { createForkOrchestration } from '../../../desktop/src/main/maker-orchestration/fork.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { forkRequest, openForkDatabase, openForkFixture } from './fork-receipt-fixture.js';

const [root, stage] = process.argv.slice(2);
const owner = 'fixture-owner';
const caller = 'renderer';
const target = { agentKind: 'pi' as const, model: 'other', providerId: null, agentDeviceId: null };

let desktopFork: ReturnType<typeof createForkOrchestration>['forkSessionAtMessage'];
if (stage === 'desktop') {
  mock.module('../../../desktop/src/main/maker-orchestration/fork.desktop.js', {
    namedExports: { forkSessionAtMessage: (...args: Parameters<typeof desktopFork>) => desktopFork(...args) },
  });
}
const results = [];
const modes = ['sdk', 'sdk-redo', 'grant'];
for (const mode of modes) {
  const dir = path.join(root, mode);
  fs.mkdirSync(dir, { recursive: true });
  const ownerDirectory = ownerScopedPath(dir, owner);
  const open = fs.openSync;
  const noDirectorySync = mode === 'sdk-redo' && stage !== 'desktop' ? mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (args[0] === ownerDirectory && args[1] === 'r') throw Object.assign(new Error('no directory sync'), { code: 'EISDIR' });
    return open(...args);
  }) : undefined;
  const request = mode === 'grant' ? { ...forkRequest, target } : forkRequest;
  const effects = path.join(dir, 'dispatched');
  const idFile = path.join(dir, 'reserved-child');
  if (stage === 'desktop') {
    const database = openForkDatabase(dir);
    const recordEffect = (child: string) => fs.appendFileSync(effects, child + '\n');
    const unexpected = async (): Promise<never> => { throw new Error('unexpected shared call'); };
    desktopFork = createForkOrchestration({
      getMaker: () => ({ forkSdkSession: async () => {
        recordEffect(fs.readFileSync(idFile, 'utf8'));
        throw new Error('lost SDK reply');
      } }),
      resolveHandoffWindow: async () => null,
      sharedTask: { authorizeHistory: unexpected, authorizeExecutor: unexpected, release: unexpected, invoke: unexpected },
    }).forkSessionAtMessage;
    const legacy = await import('../../../desktop/src/main/maker-orchestration/fork-request.js');
    legacy.configureForkTargetAdmission(async (_target, child) => {
      recordEffect(child);
      process.exit(0);
    });
    await assert.rejects(legacy.runForkRequest(request), /lost SDK reply/);
    await database.close();
    continue;
  }
  const f = await openForkFixture(dir, undefined, ownerDirectory);
  f.ports.caller = caller;
  try {
    if (stage === 'reserve') {
      f.ports.enqueue = async () => { throw new Error('cancel before queue'); };
      await assert.rejects(f.requests.run(request, f.ports), /cancel before queue/);
      assert.equal((await f.requests.run({ ...request, action: 'status' }, f.ports)).state, 'failed');
      const receipts = path.join(ownerDirectory, 'fork-requests');
      const [name] = fs.readdirSync(receipts).filter(name => name.endsWith('.json'));
      fs.writeFileSync(idFile, JSON.parse(fs.readFileSync(path.join(receipts, name), 'utf8')).childId);
    } else {
      assert.equal(stage, 'reopen');
      const bind = f.ports.bindExecution;
      f.ports.bindExecution = (child, execution) => ({
        ...bind(child, execution),
        admitTarget: async target => { fs.appendFileSync(effects, child + '\n'); return target; },
      });
      const status = await f.requests.run({ ...request, action: 'status' }, f.ports);
      const create = await f.requests.run(request, f.ports);
      results.push({
        mode, effects: fs.readFileSync(effects, 'utf8').trim().split('\n').length,
        sameChild: fs.readFileSync(effects, 'utf8').trim().split('\n').every(id => id === fs.readFileSync(idFile, 'utf8')),
        sdkReplayed: fs.existsSync(f.calls), status: status.state, create: create.state,
      });
    }
  } finally { await f.close(); noDirectorySync?.mock.restore(); }
}
if (stage === 'reopen') {
  assert.deepEqual(results, modes.map(mode => ({
    mode, effects: 1, sameChild: true, sdkReplayed: false, status: 'unknown', create: 'unknown',
  })));
}
