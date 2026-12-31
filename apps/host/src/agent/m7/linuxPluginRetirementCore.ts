import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { readLinuxCutover, readLinuxRecord, type LinuxPaths } from '../../../../desktop/src/main/linuxCutoverBinding.js';
import { restartStableIdentity } from '../../../../desktop/src/main/restartStableIdentityCore.js';
import { recordedFileKey, retirementFileKey } from '../../../../desktop/src/main/sharedTaskRetirementProofCore.js';

type Receipt = ReturnType<typeof readLinuxCutover>;

function revision(file: string) {
  const stat = lstatSync(file, { bigint: true });
  return [retirementFileKey(file), stat.ctimeNs, stat.size].join('/');
}

export function pluginImportStamp(paths: LinuxPaths, receipt: Receipt, sealedAt: string,
  imported?: { key: string; text: string }) {
  if (!receipt.plugin || readLinuxCutover(paths).plugin !== receipt.plugin) return;
  const file = join(paths.target, '.host-profile-import');
  const before = revision(file);
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > 1048576n ||
        [stat.dev, restartStableIdentity(stat), stat.ctimeNs, stat.size].join('/') !== before) return;
    const bytes = readFileSync(fd);
    const text = bytes.toString('utf8');
    if (imported && (imported.key !== recordedFileKey(file) || imported.text !== text)) return;
    const manifest = JSON.parse(text);
    if (manifest?.version !== 2 || manifest.pendingFence || manifest.source !== receipt.source ||
        manifest.target !== receipt.target || !Array.isArray(manifest.entries) ||
        typeof manifest.stageKey !== 'string' || !manifest.stageKey || before !== revision(file)) return;
    const recorded = [restartStableIdentity(stat), stat.ctimeNs, stat.size].join('/');
    return createHash('sha256').update(JSON.stringify([receipt.plugin, sealedAt, recorded])).update(bytes).digest('hex');
  } finally { closeSync(fd); }
}

export function captureLinuxPluginRetirement(paths: LinuxPaths, receipt: Receipt, sealedAt: string) {
  if (!receipt.plugin) return;
  const directory = join(paths.receipt, 'registry', 'sealed');
  const files = [join(paths.receipt, 'record.json'), join(directory, 'record.json'), join(paths.target, '.host-profile-import')];
  const revisions = files.map(revision);
  const expected = pluginImportStamp(paths, receipt, sealedAt);
  if (!expected || readLinuxRecord(directory).pluginImport !== expected) return;
  return () => {
    if (readLinuxCutover(paths).plugin !== receipt.plugin ||
        files.some((file, index) => revision(file) !== revisions[index])) throw new Error('HANDOVER_UNVERIFIED');
  };
}
