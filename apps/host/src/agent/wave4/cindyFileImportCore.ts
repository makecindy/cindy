import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectCindyFile } from '../../../../desktop/src/main/cindy-files/cindyFilesCore.js';
import { captureDirectory, selectLocalFile } from '../../../../desktop/src/main/cindy-files/localFileActionsCore.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { installThemePackage } from '../../../../desktop/src/main/local-themes/packages.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { CindyFileError, isCindyPackageFilePath, type CindyFileOpenResult } from '../../../../desktop/src/shared/cindyFile.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import type { Wave4Scope } from './runtimeOwners.js';

export type CindyPackageReceipt = Exclude<CindyFileOpenResult, { type: 'plugin' }> |
  { type: 'plugin'; packageSha256: string };

function stale(): never {
  throwIpcError('PRECONDITION_FAILED', 'Original package authorization changed');
}

function captureThemeRoot() {
  const home = os.homedir();
  const directory = path.join(home, '.cindy', 'themes');
  const captured = captureDirectory(directory);
  const expected = path.join(fs.realpathSync.native(home), '.cindy', 'themes');
  const anchors = new Map<string, ReturnType<typeof captureDirectory>>();
  const check = () => {
    captured.check();
    if (path.relative(expected, captured.physical)) stale();
    for (const key of [path.dirname(directory), directory, path.join(directory, '.packages')]) {
      const anchor = anchors.get(key);
      if (anchor) anchor.check();
      const stat = fs.lstatSync(key, { bigint: true, throwIfNoEntry: false });
      if (!stat) break;
      if (!stat.isDirectory() || stat.isSymbolicLink()) stale();
      if (!anchor) anchors.set(key, captureDirectory(key));
    }
  };
  check();
  return { directory, check };
}

export async function openSelectedCindyFile(
  req: HostIpcHandlerContext, grant: Wave4Scope, input: unknown,
): Promise<CindyPackageReceipt> {
  const ticket = input && typeof input === 'object' && 'ticket' in input && input.ticket;
  if (typeof ticket !== 'string' || !/^[0-9a-f-]{36}$/.test(ticket) || !req.registerReplyCheck) stale();
  const db = getCurrentDbClientSnapshot();
  const client = req.platformClient?.captureCindyFileWindow?.() ?? stale();
  const deliver = () => {
    grant.assertCurrent();
    client.check();
    if (!db || db.userId !== req.owner.dataOwnerId || getCurrentDbClientSnapshot() !== db) stale();
  };
  const write = () => { deliver(); grant.assertBeforeCommit(); };
  let verify = write;
  req.registerReplyCheck(() => {
    try { verify(); return true; } catch { return false; }
  });
  const ask = async (action: 'take' | 'theme' | 'publish') => {
    write();
    const reply = await client.call(ticket, grant.registration.document, action, grant.signal);
    write();
    return reply;
  };
  const { filePath, physical, version, cancelled } = await ask('take');
  if (cancelled === true) return { type: 'cancelled' };
  if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || !isCindyPackageFilePath(filePath)) stale();
  const selected = selectLocalFile(filePath) ?? stale();
  if (selected.version !== version || selected.physical !== physical) stale();
  function source() {
    write();
    if (!selected.current()) stale();
  }
  try {
    source();
    let digest: string | undefined;
    const inspected = await inspectCindyFile(filePath, selected, source, hash => { digest = hash; });
    source();
    if (inspected.type === 'plugin') {
      verify = source;
      return { type: 'plugin', packageSha256: digest ?? stale() };
    }
    const root = captureThemeRoot();
    if ((await ask('theme')).directory !== root.directory) stale();
    const before = () => { source(); root.check(); };
    before();
    const names = await installThemePackage(inspected, root.directory, before, async () => {
      before();
      if ((await ask('publish')).ticket !== ticket) stale();
      before();
    });
    verify = deliver;
    deliver();
    return { type: 'theme', names };
  } catch (error) {
    verify();
    if (error instanceof CindyFileError) return { type: error.code };
    return { type: 'failed' };
  }
}
