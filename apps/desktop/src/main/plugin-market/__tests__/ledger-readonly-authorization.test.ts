import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { LEDGER_PENDING_FILE, PluginMarketLedger, type PluginMarketInstallationRecord } from '../ledger';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function harness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-plugin-ledger-readonly-'));
  roots.push(root);
  const dir = path.join(root, 'plugin-market');
  const filePath = path.join(dir, 'ledger.v1.json');
  return { dir, filePath, ledger: new PluginMarketLedger(filePath) };
}

function record(overrides: Partial<PluginMarketInstallationRecord> = {}): PluginMarketInstallationRecord {
  return {
    pluginId: `c${'a'.repeat(24)}`,
    ghostId: 'cindy-test',
    releaseId: 'release-1',
    version: '1.0.0',
    sha256: 'b'.repeat(64),
    scope: 'public',
    organizationId: null,
    source: 'market',
    installed: true,
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

const ledgerText = (records: PluginMarketInstallationRecord[], main = false) => JSON.stringify({
  schemaVersion: 1,
  installations: Object.fromEntries(records.map(item => [item.ghostId, item])),
  ...(main ? { defaultInstallOptOuts: {} } : {}),
}, null, 2) + '\n';

function snapshot(dir: string): string[] {
  return fs.readdirSync(dir).sort().map((name) => {
    const file = path.join(dir, name);
    const info = fs.statSync(file, { bigint: true });
    return `${name}:${info.mtimeNs}:${fs.readFileSync(file, 'utf8')}`;
  });
}

const target = { ghostId: 'cindy-test' };

it('lets the uninstall finish local cleanup before propagating a failed ledger publication', async () => {
  const { dir, filePath, ledger } = harness();
  const installed = record();
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(filePath, ledgerText([installed], true));
  const failure = new Error('synthetic market ledger publication failure');
  const rename = fs.renameSync;
  const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (to === filePath) throw failure;
    rename(from, to);
  });
  const clearPageActivity = vi.fn();
  try {
    await expect(ledger.removeWithInstallation(installed, 'local', () => {}, async commit => {
      commit();
      clearPageActivity();
    })).rejects.toBe(failure);
  } finally {
    renameSpy.mockRestore();
  }
  expect(clearPageActivity).toHaveBeenCalledOnce();
  expect(fs.existsSync(path.join(dir, LEDGER_PENDING_FILE))).toBe(true);
  ledger.recoverInterruptedWrite();
  expect(ledger.installationForGhost(installed.ghostId)?.installed).toBe(false);
});

describe('installationForAuthorizationReadOnly', () => {
  it('reads a lone .bak in place: both queries leave the original backup untouched', () => {
    const { dir, filePath, ledger } = harness();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${filePath}.bak`, ledgerText([record()], true));
    const before = snapshot(dir);

    const readOnly = ledger.installationForAuthorizationReadOnly(target);
    expect(snapshot(dir)).toEqual(before);
    expect(readOnly).toMatchObject({ ghostId: 'cindy-test', version: '1.0.0' });

    expect(ledger.installationForAuthorization(target)).toEqual(readOnly);
    expect(snapshot(dir)).toEqual(before);
  });

  it('applies a valid pending journal in memory: the record its replay writes, files untouched', () => {
    const { dir, filePath, ledger } = harness();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, ledgerText([record()], true));
    const replayed = record({ version: '2.0.0', releaseId: 'release-2' });
    fs.writeFileSync(path.join(dir, LEDGER_PENDING_FILE), JSON.stringify({ schemaVersion: 1, targets: {
      namespaced: ledgerText([]), custom: ledgerText([]), main: ledgerText([replayed], true),
    } }, null, 2) + '\n');
    const before = snapshot(dir);

    const readOnly = ledger.installationForAuthorizationReadOnly(target);
    expect(snapshot(dir)).toEqual(before);
    expect(readOnly).toMatchObject({ version: '2.0.0', releaseId: 'release-2' });

    expect(ledger.installationForAuthorization(target)).toEqual(readOnly);
    expect(snapshot(dir)).toEqual(before);
    ledger.recoverInterruptedWrite();
    expect(fs.existsSync(path.join(dir, LEDGER_PENDING_FILE))).toBe(false);
  });

  it('refuses when the pending journal cannot be read, as the repairing read does, and writes nothing', () => {
    const { dir, filePath, ledger } = harness();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, ledgerText([record()], true));
    fs.writeFileSync(path.join(dir, LEDGER_PENDING_FILE), '{ not json');
    const before = snapshot(dir);

    expect(() => ledger.installationForAuthorizationReadOnly(target)).toThrow('Plugin market ledger is unreadable');
    expect(snapshot(dir)).toEqual(before);
    expect(() => ledger.installationForAuthorization(target)).toThrow('pending write is unreadable');
  });

  it('refuses a corrupt ledger without renaming or rewriting it', () => {
    const { dir, filePath, ledger } = harness();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(filePath, '{ not json');
    const before = snapshot(dir);

    expect(() => ledger.installationForAuthorizationReadOnly(target)).toThrow('Plugin market ledger is unreadable');
    expect(snapshot(dir)).toEqual(before);
    expect(() => ledger.installationForAuthorization(target)).toThrow('Plugin market ledger is unreadable');
  });

  it('answers absent with no ledger at all, creating nothing', () => {
    const { dir, ledger } = harness();
    expect(ledger.installationForAuthorizationReadOnly(target)).toBeNull();
    expect(fs.existsSync(dir)).toBe(false);
  });
});

describe('uninstall against an interrupted market publication', () => {
  it('checks the complete pending view and leaves every file untouched on rejection', () => {
    const { dir, filePath, ledger } = harness();
    const old = record({ namespace: null });
    const next = { ...old, releaseId: 'new-release', version: '2.0.0' };
    fs.mkdirSync(dir, { recursive: true });
    const namespaced = path.join(dir, 'ns-ledger.v1.json');
    const custom = path.join(dir, 'custom-ledger.v1.json');
    fs.writeFileSync(filePath + '.bak', ledgerText([old], true));
    fs.writeFileSync(custom, ledgerText([]));
    fs.writeFileSync(custom + '.bak', ledgerText([]));
    fs.writeFileSync(namespaced + '.bak', ledgerText([]));
    const targets = { main: ledgerText([next], true), custom: ledgerText([]), namespaced: ledgerText([]) };
    const pending = path.join(dir, LEDGER_PENDING_FILE);
    fs.writeFileSync(pending + '.bak', JSON.stringify({ schemaVersion: 1, targets }));
    const initial = snapshot(dir);
    expect(ledger.installationForLocalUninstall(next)).toEqual(next);
    expect(ledger.installationForLocalUninstall({ ...next, pluginId: 'wrong' })).toBeNull();
    expect(ledger.installationForLocalUninstall({ ...next, ghostId: 'absent' })).toBeNull();
    expect(ledger.markRemovedRecordIfUnchanged(old, 'owner')).toBe(false);
    expect(snapshot(dir)).toEqual(initial);
    for (const corrupt of ['{', JSON.stringify({ schemaVersion: 1, targets: {
      ...targets, custom: ledgerText([{ ...next, source: 'local-market' }]),
    } })]) {
      fs.writeFileSync(pending, corrupt);
      const before = snapshot(dir);
      expect(() => ledger.installationForLocalUninstall({ ghostId: 'unrelated' })).toThrow();
    expect(() => ledger.installationForLocalUninstall(next)).toThrow();
      expect(() => ledger.markRemovedRecordIfUnchanged(next, 'owner')).toThrow();
      expect(snapshot(dir)).toEqual(before);
    }
    fs.unlinkSync(pending);
    expect(ledger.markRemovedRecordIfUnchanged(next, 'owner')).toBe(true);
    expect(fs.existsSync(pending + '.bak')).toBe(false);
    expect(ledger.installationForPlugin(next)?.installed).toBe(false);
  });
});

it('preserves a newer pending release that arrived after preflight and before lock admission', () => {
  const { dir, ledger } = harness();
  const previous = record();
  ledger.upsertInstallation(previous);
  const pending = path.join(dir, LEDGER_PENDING_FILE);
  const current = record({ releaseId: 'replacement', version: '2.0.0' });
  const interrupted = JSON.stringify({ schemaVersion: 1, targets: {
    main: ledgerText([current], true), custom: ledgerText([]), namespaced: ledgerText([]),
  } });
  let atAdmission: string[] | undefined;
  const exec = DatabaseSync.prototype.exec;
  const enter = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function(this: DatabaseSync, sql: string) {
    if (sql === 'BEGIN IMMEDIATE') {
      fs.writeFileSync(pending, interrupted);
      atAdmission = snapshot(dir);
    }
    return exec.call(this, sql);
  });
  try {
    expect(ledger.markRemovedRecordIfUnchanged(previous, 'owner')).toBe(false);
    expect(snapshot(dir)).toEqual(atAdmission);
    expect(ledger.installationForLocalUninstall(current)).toEqual(current);
  } finally {
    enter.mockRestore();
  }
});

it('restarts a read that overlapped a complete publication of all three ledger files', () => {
  const { filePath, ledger } = harness();
  ledger.upsertInstallation(record());
  const read = fs.readFileSync;
  let published = false;
  const intercept = vi.spyOn(fs, 'readFileSync').mockImplementation((...args: Parameters<typeof read>) => {
    const contents = read(...args);
    if (!published && args[0] === filePath) {
      published = true;
      new PluginMarketLedger(filePath).upsertInstallation(record({ version: '2.0.0' }));
    }
    return contents;
  });
  try {
    expect(ledger.installationForLocalUninstall(target)?.version).toBe('2.0.0');
  } finally {
    intercept.mockRestore();
  }
});
