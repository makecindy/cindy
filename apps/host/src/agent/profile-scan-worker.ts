import { lstatSync, readdirSync, realpathSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { isUserFile, mayHoldUserFiles } from './userFilesCore.ts';

export type ScanPart = Uint8Array | { folder: string } | { directory: string; name: string };
const ENTRIES_PER_REPLY = 1_000;

export function encodeFields(path: string, stat: BigIntStats) {
  const fields = [stat.ino, stat.birthtimeNs, stat.mode];
  if (stat.isFile()) fields.push(stat.size, stat.mtimeNs, stat.ctimeNs);
  return JSON.stringify([path, ...fields.map(String)]);
}

export const lastChange = (stat: BigIntStats) => stat.isDirectory() ? stat.birthtimeNs : stat.ctimeNs;

export const isFinderFile = (name: string, stat: BigIntStats) => name === '.DS_Store' && stat.isFile() && stat.nlink === 1n;

function scanFolder(root: string, hostOwned: boolean, folder: string) {
  const parts: ScanPart[] = [];
  let changedAt = 0n;
  let text = '';
  let left = ENTRIES_PER_REPLY;
  const leave = (part?: ScanPart) => {
    if (text) parts.push(new TextEncoder().encode(text));
    text = '';
    if (part) parts.push(part);
  };
  const visit = (directory: string) => {
    const userFiles = hostOwned && mayHoldUserFiles(root, directory);
    for (const name of readdirSync(directory).sort()) {
      const path = join(directory, name);
      if (userFiles && isUserFile(root, path)) continue;
      const stat = lstatSync(path, { bigint: true });
      left--;
      if (hostOwned && isFinderFile(name, stat)) continue;
      if (!stat.isFile() && !stat.isDirectory()) { leave({ directory, name }); continue; }
      text += encodeFields(path, stat);
      if (lastChange(stat) > changedAt) changedAt = lastChange(stat);
      if (stat.isFile()) continue;
      if (realpathSync.native(path) !== path) throw new Error('Folder is not at its own path');
      if (left > 0) visit(path); else leave({ folder: path });
    }
  };
  visit(folder);
  leave();
  return { parts, changedAt };
}

const port = parentPort;
const job = workerData?.profileScan as { root: string; hostOwned: boolean } | undefined;
if (port && job) {
  port.on('message', (path: string) => {
    const { parts, changedAt } = scanFolder(job.root, job.hostOwned, path);
    port.postMessage({ path, parts, changedAt }, parts.flatMap(part => part instanceof Uint8Array ? [part.buffer as ArrayBuffer] : []));
  });
}
