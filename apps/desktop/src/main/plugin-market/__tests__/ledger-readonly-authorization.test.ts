import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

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

describe('installationForAuthorizationReadOnly', () => {
  it('reads a lone .bak in place: the same record as the repairing read, nothing renamed', () => {
    const { dir, filePath, ledger } = harness();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(`${filePath}.bak`, ledgerText([record()], true));
    const before = snapshot(dir);

    const readOnly = ledger.installationForAuthorizationReadOnly(target);
    expect(snapshot(dir)).toEqual(before);
    expect(readOnly).toMatchObject({ ghostId: 'cindy-test', version: '1.0.0' });

    expect(ledger.installationForAuthorization(target)).toEqual(readOnly);
    expect(fs.readdirSync(dir).sort()).toEqual(['ledger.v1.json']);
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
