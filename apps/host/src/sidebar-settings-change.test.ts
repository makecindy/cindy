import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { commitVolatileAppSession, getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../desktop/src/main/appSessionState.ts';
import { initLogger } from '../../desktop/src/main/logger.ts';
import { setProjectHidden } from '../../desktop/src/main/sidebarSettingsStoreCore.ts';
import { configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { normalizeProjectKey } from '../../desktop/src/shared/projectKeys.ts';
import { applySidebarSettingsChange as writeSidebarSettingsChange } from './sidebar-settings-change.ts';

const ALPHA = '/work/alpha';
const PINNED = 'local:/work/pinned';
const applySidebarSettingsChange = (change: unknown) => writeSidebarSettingsChange(change, () => {});

function setup(t: test.TestContext) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-sidebar-change-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  configureUserDataDir(root);
  initLogger({ logDir: path.join(root, 'logs'), level: 'warn', isPackaged: true, version: 'sidebar-fixture' });
  commitVolatileAppSession('cloud', 'user-1');
  const file = ownerScopedUserDataPath('sidebar-settings.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{}\n');
  return { root, file, read: () => JSON.parse(fs.readFileSync(file, 'utf8')) };
}

const pin = { op: 'pinnedOrder', dataOwnerId: 'user-1', mutation: { kind: 'promote', entryId: PINNED } };

test('a Host change made while Desktop holds the sidebar lock for a read-modify-write is kept', async t => {
  const { read } = setup(t);
  let hostChange: Promise<unknown> | undefined;
  const desktopOwner = getActiveDataOwnerPushStamp();
  const changed = await setProjectHidden({ ...desktopOwner, projectKey: ALPHA, hidden: true }, () => {
    hostChange ??= applySidebarSettingsChange(pin);
  });
  assert.equal(changed, true);
  assert.ok(hostChange);
  const saved = await hostChange;
  assert.deepEqual(read().pinnedOrder, [PINNED]);
  assert.deepEqual(read().hiddenProjectKeys, [normalizeProjectKey(ALPHA)]);
  assert.deepEqual(saved, { pinnedOrder: [PINNED], hiddenProjectKeys: [normalizeProjectKey(ALPHA)], hiddenMainViewGhostIds: [] });
});

test('a Host change waits for the sidebar lock held by the Desktop process, and both changes are kept', { timeout: 30_000 }, async t => {
  const { root, read } = setup(t);
  const writer = fileURLToPath(new URL('./test-support/sidebar-desktop-writer.ts', import.meta.url));
  const desktop = spawn(process.execPath, [...process.execArgv.filter(arg => !arg.startsWith('--test')), writer, root, ALPHA], {
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  const exited = once(desktop, 'close');
  t.after(async () => {
    if (desktop.exitCode === null && desktop.signalCode === null) desktop.kill();
    await exited;
  });
  const lines = createInterface({ input: desktop.stdout })[Symbol.asyncIterator]();
  assert.equal((await lines.next()).value, 'holding');

  let hostWaiting = () => {};
  const hostBlocked = new Promise<'waiting'>(resolve => { hostWaiting = () => resolve('waiting'); });
  const open = fsp.open;
  t.mock.method(fsp, 'open', async (...args: Parameters<typeof fsp.open>) => {
    try {
      return await open(...args);
    } catch (error) {
      if (String(args[0]).endsWith('sidebar-settings.json.lock') && (error as NodeJS.ErrnoException).code === 'EEXIST') hostWaiting();
      throw error;
    }
  });
  const hostChange = applySidebarSettingsChange(pin);
  const hostState = await Promise.race([hostChange.then(() => 'finished' as const), hostBlocked]);
  desktop.stdin.end();

  assert.deepEqual(JSON.parse((await lines.next()).value ?? ''), { changed: true });
  assert.deepEqual(await exited, [0, null]);
  await hostChange;
  assert.deepEqual(read().pinnedOrder, [PINNED]);
  assert.deepEqual(read().hiddenProjectKeys, [normalizeProjectKey(ALPHA)]);
  assert.equal(hostState, 'waiting');
});

test('a web change applies one operation and keeps a Desktop change the page never saw', async t => {
  const { read } = setup(t);
  const desktopOwner = getActiveDataOwnerPushStamp();
  assert.equal(await setProjectHidden({ ...desktopOwner, projectKey: ALPHA, hidden: true }), true);
  await applySidebarSettingsChange(pin);
  await applySidebarSettingsChange({ op: 'mainViewHidden', dataOwnerId: 'user-1', ghostId: 'fixture-ghost', hidden: true });
  await applySidebarSettingsChange({ op: 'projectHidden', dataOwnerId: 'user-1', projectKey: '/work/beta', hidden: true });
  assert.deepEqual(read(), {
    pinnedOrder: [PINNED],
    hiddenProjectKeys: [normalizeProjectKey(ALPHA), normalizeProjectKey('/work/beta')],
    hiddenMainViewGhostIds: ['fixture-ghost'],
  });
});

test('a whole-mirror save from an older page, or a change for another account, is refused without writing', async t => {
  const { file } = setup(t);
  const desktopOwner = getActiveDataOwnerPushStamp();
  await setProjectHidden({ ...desktopOwner, projectKey: ALPHA, hidden: true });
  const before = fs.readFileSync(file, 'utf8');
  const mirror = { pinnedOrder: [PINNED], hiddenProjectKeys: [], hiddenMainViewGhostIds: [] };
  await assert.rejects(applySidebarSettingsChange(mirror), /INVALID_PARAMS/);
  await assert.rejects(applySidebarSettingsChange({ ...mirror, dataOwnerId: 'user-1' }), /INVALID_PARAMS/);
  await assert.rejects(applySidebarSettingsChange({ ...pin, dataOwnerId: 'user-2' }), /PRECONDITION_FAILED/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});
