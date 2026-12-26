import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ownerScopedPath } from '../../dataOwnerPath';
import { assertBetaMaintenanceIdle, withBetaMaintenance } from '../betaMaintenance';
import { dbSlimmingRequestPath, writeDbSlimmingRequest } from '../maintenanceStore';

let root: string;
let file: string;
const ownerId = 'local-v1';

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-beta-maintenance-')));
  file = path.join(root, 'cindy-local-v1.db');
  fs.writeFileSync(file, 'original');
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it.each(['scheduled', 'swap-prepared', 'replacement-installed'] as const)(
  'blocks a %s cleanup without consuming the backup marker or touching the database', async phase => {
    await assertBetaMaintenanceIdle(file);
    expect(fs.readdirSync(root)).toEqual([path.basename(file)]);
    writeDbSlimmingRequest(root, {
      version: 1, id: randomUUID(), ownerId, createdAt: 2_000, scannedAt: 2_000, archivedBeforeMs: 1_000,
      archiveAgeMonths: 3, deletedTaskCount: 0, archivedTaskCount: 0, messageCount: 0, beforeBytes: 8,
      backupEnabled: false, phase,
    });
    const marker = dbSlimmingRequestPath(root);
    fs.renameSync(marker, marker + '.bak');
    const before = fs.readFileSync(marker + '.bak');
    await assertBetaMaintenanceIdle(path.join(root, 'cindy-another.db'));
    await expect(assertBetaMaintenanceIdle(file)).rejects.toThrow('BETA_RECOVERY_MAINTENANCE_BUSY');
    const run = vi.fn();
    await expect(withBetaMaintenance(file, run)).rejects.toThrow('BETA_RECOVERY_MAINTENANCE_BUSY');
    expect(run).not.toHaveBeenCalled();
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(marker + '.bak')).toEqual(before);
    expect(fs.readFileSync(file, 'utf8')).toBe('original');
  },
);

it.each(['pending', 'switching', 'completed'])('blocks an unfinished %s workspace move', async phase => {
  const directory = ownerScopedPath(root, ownerId, 'workspace-migrations');
  fs.mkdirSync(directory, { recursive: true });
  const botId = 'bot-a';
  const journal = path.join(directory, createHash('sha256').update(botId).digest('hex') + '.json');
  const receipt = {
    version: 1, id: randomUUID(), botId, target: path.join(root, 'target'), sourceIdentity: 'a',
    parentIdentity: 'b', pid: process.pid, processToken: 'embedded', phase, backupRemaining: phase === 'completed',
  };
  const before = JSON.stringify(receipt);
  fs.writeFileSync(journal, before);
  await expect(assertBetaMaintenanceIdle(file)).rejects.toThrow('MIGRATION_BUSY');
  const run = vi.fn().mockResolvedValue('ok');
  await expect(withBetaMaintenance(file, run)).rejects.toThrow('MIGRATION_BUSY');
  expect(run).not.toHaveBeenCalled();
  expect(fs.readFileSync(journal, 'utf8')).toBe(before);
  fs.writeFileSync(journal, JSON.stringify({ ...receipt, phase: 'completed', backupRemaining: false }));
  await expect(withBetaMaintenance(file, run)).resolves.toBe('ok');
});
