import { mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import * as atomic from '../../utils/atomicWriteFile.js';
import { createBotReadStateStorage } from '../botReadStateStorage.js';
import { captureBotResourceRoot, runBotReadState } from '../botReadStateCore.js';

let root: string;
beforeEach(() => { root = mkdtempSync(path.join(os.tmpdir(),'read-state-')); for (const id of ['A','B']) mkdirSync(path.join(root,id)); });
afterEach(() => { vi.restoreAllMocks(); rmSync(root,{ recursive: true, force: true }); });
function fixture(beforeWrite?: () => Promise<void>) {
  const state = { owner: 'A', hold: 1, trusted: true };
  const push = vi.fn();
  const directory = path.join(root,'A','bot-read-state');
  const storage = createBotReadStateStorage({ currentOwner: () => ({ dataOwnerId: state.owner, generation: 1 }),
    boundaryPending: () => false, ownerRoot: () => directory, publish: push, beforeWrite });
  const run = (action: string, time = 1) => {
    const hold = state.hold;
    const input = { action, owner: { dataOwnerId: state.owner, generation: 1 }, ...(action === 'merge'
      ? { positions: [{ identity: { kind: 'bot', id: '1' }, ackAt: time }] } : {}) };
    return runBotReadState(storage, input, () => { if (!state.trusted) throw new Error('untrusted window'); },
      () => { if (state.hold !== hold) throw new Error('hold changed'); }, captureBotResourceRoot(root));
  };
  return { run, state, push, directory };
}
it.each(['merge','snapshot'])('requires a trusted main or secondary window for %s', action => {
  const {run,state,push} = fixture(); state.trusted = false;
  expect(() => run(action)).toThrow('window');
  expect(readdirSync(path.join(root,'A'))).toEqual([]); expect(push).not.toHaveBeenCalled();
});
it('guards the actual queued write and leaves the previous data on lease loss', async () => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const barrier = vi.fn(async () => {});
  const f = fixture(barrier);
  await f.run('merge');
  const file = path.join(f.directory,readdirSync(f.directory)[0]!);
  const original = readFileSync(file);
  barrier.mockImplementationOnce(async () => { entered.resolve(); await resume.promise; });
  const pending = f.run('merge', 3); await entered.promise; f.state.hold++; resume.resolve();
  await expect(pending).rejects.toThrow(); expect(readFileSync(file)).toEqual(original); expect(f.push).toHaveBeenCalledTimes(1);
});
it('retains the monotonic merge and rejects a linked acknowledgement target', async () => {
  const f = fixture();
  await Promise.all([3,8,2,5].map(x => f.run('merge',x)));
  expect((await f.run('snapshot')).positions[0]?.ackAt).toBe(8);
  const target = path.join(f.directory,readdirSync(f.directory)[0]!);
  const sentinel = path.join(root,'B','sentinel'); writeFileSync(sentinel,'untouched');
  rmSync(target); symlinkSync(sentinel,target);
  await expect(f.run('merge',12)).rejects.toThrow(); expect(readFileSync(sentinel,'utf8')).toBe('untouched');
});

it.each(['hold','owner'])('keeps committed bytes and checks delivery authority on a post-commit %s change', async change => {
  const f = fixture();
  const write = atomic.atomicWriteFileSync;
  vi.spyOn(atomic,'atomicWriteFileSync').mockImplementationOnce((...args) => {
    write(...args);
    if (change === 'owner') f.state.owner = 'B';
    else f.state.hold++;
  });
  const result = f.run('merge', 9);
  if (change === 'owner') await expect(result).rejects.toThrow('BOT_READ_OWNER_CHANGED');
  else await expect(result).resolves.toMatchObject({ revision: 1 });
  const file = path.join(f.directory,readdirSync(f.directory)[0]!);
  expect(JSON.parse(readFileSync(file,'utf8')).position.ackAt).toBe(9);
  expect(f.push).toHaveBeenCalledTimes(change === 'owner' ? 0 : 1);
});

it('checks the captured owner again when a committed change triggers an account switch before delivery', async () => {
  const f = fixture();
  f.push.mockImplementationOnce(() => { f.state.owner = 'B'; });
  await expect(f.run('merge', 10)).rejects.toThrow('BOT_READ_OWNER_CHANGED');
  expect(f.push).toHaveBeenCalledTimes(1);
  const file = path.join(f.directory,readdirSync(f.directory)[0]!);
  expect(JSON.parse(readFileSync(file,'utf8')).position.ackAt).toBe(10);
});

it('accepts a startup-approved linked configured userData root or ancestor link and rejects unapproved links, swaps, retargeting and linked children', () => {
  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const previousUserDataDir = getUserDataDir();
  try {
    const external = path.join(root, 'external-userdata');
    const alternate = path.join(root, 'alternate-userdata');
    const linkedRoot = path.join(root, 'linked-userdata');
    const unconfiguredLink = path.join(root, 'unconfigured-link');
    mkdirSync(path.join(external, 'A', 'bot-read-state'), { recursive: true });
    mkdirSync(alternate, { recursive: true });
    symlinkSync(external, linkedRoot, dirLinkType);
    symlinkSync(external, unconfiguredLink, dirLinkType);
    configureUserDataDir(linkedRoot);

    const guard = captureBotResourceRoot(linkedRoot);
    const validTarget = path.join(linkedRoot, 'A', 'bot-read-state', 'entry.json');
    expect(() => guard(validTarget, true)).not.toThrow();

    const unconfiguredGuard = captureBotResourceRoot(unconfiguredLink);
    expect(() => unconfiguredGuard(path.join(unconfiguredLink, 'A'))).toThrow('Resource root changed');

    const childLink = path.join(external, 'A', 'escaped');
    symlinkSync(alternate, childLink, dirLinkType);
    expect(() => guard(path.join(linkedRoot, 'A', 'escaped', 'entry.json'), true)).toThrow('Unsafe resource path');

    renameSync(external, path.join(root, 'external-moved'));
    mkdirSync(external, { recursive: true });
    expect(() => guard(validTarget, true)).toThrow('Resource root changed');

    unlinkSync(linkedRoot);
    symlinkSync(alternate, linkedRoot, dirLinkType);
    expect(() => guard(validTarget, true)).toThrow('Resource root changed');
    expect(() => captureBotResourceRoot(linkedRoot)).toThrow('Resource root changed');

    unlinkSync(linkedRoot);
    mkdirSync(linkedRoot, { recursive: true });
    configureUserDataDir(linkedRoot);
    expect(() => guard(validTarget, true)).toThrow('Resource root changed');
    expect(() => captureBotResourceRoot(linkedRoot)).toThrow('Resource root changed');

    const physicalRoaming = path.join(root, 'physical-roaming');
    const alternateRoaming = path.join(root, 'alternate-roaming');
    const linkedRoaming = path.join(root, 'Roaming');
    const ancestorRoot = path.join(linkedRoaming, 'Cindy');
    mkdirSync(path.join(physicalRoaming, 'Cindy', 'A', 'bot-read-state'), { recursive: true });
    mkdirSync(path.join(alternateRoaming, 'Cindy', 'A', 'bot-read-state'), { recursive: true });
    symlinkSync(physicalRoaming, linkedRoaming, dirLinkType);
    configureUserDataDir(ancestorRoot);

    const ancestorGuard = captureBotResourceRoot(ancestorRoot);
    const ancestorTarget = path.join(ancestorRoot, 'A', 'bot-read-state', 'entry.json');
    expect(() => ancestorGuard(ancestorTarget, true)).not.toThrow();

    unlinkSync(linkedRoaming);
    symlinkSync(alternateRoaming, linkedRoaming, dirLinkType);
    configureUserDataDir(ancestorRoot);
    expect(() => ancestorGuard(ancestorTarget, true)).toThrow('Resource root changed');
    expect(() => captureBotResourceRoot(ancestorRoot)).toThrow('Resource root changed');

    const normalRoot = path.join(root, 'normal-userdata');
    mkdirSync(normalRoot, { recursive: true });
    configureUserDataDir(normalRoot);
    rmSync(normalRoot, { recursive: true, force: true });
    symlinkSync(alternate, normalRoot, dirLinkType);
    configureUserDataDir(normalRoot);
    expect(() => captureBotResourceRoot(normalRoot)).toThrow('Resource root changed');
  } finally {
    configureUserDataDir(previousUserDataDir);
  }
});
