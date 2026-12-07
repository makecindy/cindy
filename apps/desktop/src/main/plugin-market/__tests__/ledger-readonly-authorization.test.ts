import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { LEDGER_PENDING_FILE, PluginMarketLedger, type PluginMarketInstallationRecord } from '../ledger';

/**
 * 测试价值
 * - 被测生产入口：PluginMarketLedger.installationForAuthorizationReadOnly（Host 的 setup-status 在 hold 中判
 *   tokenBroker 资格时读市场账本用它），对照同一份文件上的 installationForAuthorization（修复型读取）。
 * - 用户可观察结果：桌面占用 profile 时，Host 的显示查询读到与修复型读取相同的安装记录，但账本目录逐文件
 *   （名称、字节、mtime）不变；证据读不了时同样拒绝，不把它当成“没有记录”。
 * - 现有覆盖缺口：4B-5 收敛复验 P1-2——资格判定经 readFiles 恢复读取，只剩 .bak 时改名为主账本，有 pending
 *   journal 时写出三份账本并删除 journal；现有账本测试只覆盖修复型读取。
 * - 最小失败输入与 tier：主账本缺失只剩 .bak；有效 pending（快照与主账本不同）；pending 不可读；主账本损坏。unit。
 */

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

/** Every file in the ledger directory with its bytes and mtime (ns). */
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

    // Control: the repairing read gives the same answer and restores the backup.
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

    // Control: the repairing read replays the journal and lands on the same record.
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
