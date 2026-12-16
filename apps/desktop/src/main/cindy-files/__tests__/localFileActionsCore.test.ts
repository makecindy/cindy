import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, expect, it, vi } from 'vitest';
import { createPendingCindyInstallQueue } from '../../cindy-brain/openFileInstallCore.js';
import { openCindyFile } from '../cindyFilesCore.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

it('binds the import to the selected file and document, and consumes it once', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'device-file-open-')));
  roots.push(root);
  const file = path.join(root, 'chosen.cindy');
  const zip = new JSZip();
  zip.file('cindy.json', JSON.stringify({ formatVersion: 1, type: 'theme', themes: ['mist.json'] }));
  zip.file('mist.json', '{}');
  await fs.promises.writeFile(file, await zip.generateAsync({ type: 'nodebuffer' }));
  const owner = { dataOwnerId: 'local-user', ownerGeneration: 1 };
  let document = {};
  const queue = createPendingCindyInstallQueue<number>({ document: () => document, readTargetId: id => id,
    notifyTarget() {}, reportNotificationFailure() {} });
  const installTheme = vi.fn(async () => ['mist']), broadcastThemes = vi.fn(async () => {});
  const issue = () => {
    expect(queue.queuePendingCindyInstall(file, 1, owner, () => owner)).toBe(true);
    return queue.peekPendingCindyInstall(1)!.id;
  };
  const open = (id: string) => openCindyFile({ pendingInstallId: id }, 1, {
    claimPendingInstall: queue.claimSelection, readOwnerScope: () => 'local-user', installTheme, broadcastThemes, reportFailure() {},
  }, () => {});
  const expired = issue();
  document = {};
  expect(await open(expired)).toEqual({ type: 'cancelled' });
  const changed = issue();
  fs.renameSync(file, file + '.old');
  fs.copyFileSync(file + '.old', file);
  expect(await open(changed)).toEqual({ type: 'cancelled' });
  expect(installTheme).toHaveBeenCalledTimes(0);
  expect(broadcastThemes).toHaveBeenCalledTimes(0);
  const valid = issue();
  expect(await open(valid)).toEqual({ type: 'theme', names: ['mist'] });
  expect(await open(valid)).toEqual({ type: 'cancelled' });
  expect(installTheme).toHaveBeenCalledTimes(1);
  expect(broadcastThemes).toHaveBeenCalledTimes(1);
});

it('follows a linked ancestor folder but refuses a linked package file', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'device-file-link-')));
  roots.push(root);
  const zip = new JSZip();
  zip.file('cindy.json', JSON.stringify({ formatVersion: 1, type: 'theme', themes: ['mist.json'] }));
  zip.file('mist.json', '{}');
  const real = path.join(root, 'real');
  fs.mkdirSync(real);
  fs.writeFileSync(path.join(real, 'chosen.cindy'), await zip.generateAsync({ type: 'nodebuffer' }));
  fs.symlinkSync(real, path.join(root, 'alias'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.symlinkSync(path.join(real, 'chosen.cindy'), path.join(real, 'link.cindy'), 'file');
  const installTheme = vi.fn(async () => ['mist']);
  const open = (file: string) => openCindyFile(file, 1, {
    claimPendingInstall: () => null, readOwnerScope: () => 'local-user', installTheme, broadcastThemes: async () => {}, reportFailure() {},
  }, () => {});
  expect(await open(path.join(real, 'link.cindy'))).toEqual({ type: 'invalid' });
  expect(installTheme).not.toHaveBeenCalled();
  expect(await open(path.join(root, 'alias', 'chosen.cindy'))).toEqual({ type: 'theme', names: ['mist'] });
  expect(installTheme).toHaveBeenCalledTimes(1);
});

it('passes the original task document guard to the database move dispatch', async () => {
  let current = true, sent = 0;
  const check = () => { if (!current) throw Error('original document retired'); };
  vi.doMock('../../mcp-integrations/createProject.js', () => ({
    withLocalProjectContext: async (_id: string, run: (context: object) => Promise<unknown>) => run({ assertCurrent() {} }),
  }));
  vi.doMock('../../im/binding.js', () => ({ bindingStore: {} }));
  vi.doMock('../../localDb/ipc/sessions.js', () => ({
    async updateSessionInDb(_id: string, _patch: unknown, _origin: unknown, guard: { preSend?: () => void }) {
      await Promise.resolve();
      current = false;
      guard.preSend?.();
      sent++;
      return { id: 'task' };
    },
  }));
  try {
    const { moveSessionProjectFromHost } = await import('../../mcp-integrations/moveSession.js');
    await expect(moveSessionProjectFromHost(() => false, 'task', null, check)).rejects.toThrow('original document retired');
    expect(sent).toBe(0);
  } finally {
    vi.doUnmock('../../localDb/ipc/sessions.js');
    vi.doUnmock('../../mcp-integrations/createProject.js');
    vi.doUnmock('../../im/binding.js');
  }
});
