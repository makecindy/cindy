import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { serializeAccountDeletionReceiptRecord } from '@cindy/auth-client';
import { readAtomicSafeRecord } from '../authSafeStorageHealth.js';
import { readLifecycleContactSession, queryLifecycleDeletionStatus, readLifecycleDeletionReceipt } from '../accountLifecycleReadCore.js';

const status = { status: 'pending' as const, requestedAt: '2026-01-01T00:00:00.000Z', deleteAfter: '2026-02-01T00:00:00.000Z' };
const encoded = (realm: 'cn' | 'global', identity: string) => 'fixture:' + serializeAccountDeletionReceiptRecord(realm, 'fixture-receipt', identity);

describe('account deletion receipt reads', () => {
  let directory: string;
  let file: string;
  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'lifecycle-read-'));
    file = path.join(directory, 'receipt.enc');
  });
  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
  function snapshot() {
    return fs.readdirSync(directory).sort().map(name => {
      const entry = path.join(directory, name);
      const stat = fs.statSync(entry, { bigint: true });
      return [name, stat.ino, stat.mtimeNs, fs.readFileSync(entry)];
    });
  }
  function readReceipt() {
    return readLifecycleDeletionReceipt(() => {
      const result = readAtomicSafeRecord({
        filepath: file, isEncryptionAvailable: () => true,
        readFileUtf8: entry => fs.readFileSync(entry, 'utf8'),
        decryptBase64: value => {
          if (!value.startsWith('fixture:')) throw new Error('invalid fixture');
          return value.slice(8);
        },
      });
      return result.status === 'ok' ? result.value : null;
    }, 'cn');
  }

  it.each([
    ['backup only', '.bak', encoded('cn', 'A'), true],
    ['malformed', '', 'fixture:{', false],
    ['undecipherable', '', 'invalid', false],
    ['foreign realm', '', encoded('global', 'A'), false],
    ['foreign identity', '', encoded('cn', 'B'), false],
  ] as const)('leaves all files intact for %s', async (_name, suffix, bytes, canQuery) => {
    fs.writeFileSync(file + suffix, bytes);
    const before = snapshot();
    const query = vi.fn(async () => status);
    const result = await queryLifecycleDeletionStatus({ readReceipt, realm: 'cn', identity: 'A', isCurrent: () => true, query });
    expect(result).toEqual(canQuery ? status : null);
    expect(query).toHaveBeenCalledTimes(canQuery ? 1 : 0);
    expect(snapshot()).toEqual(before);
  });

  it('queries a signed-out receipt in its own realm and discards the result after an identity change', async () => {
    fs.writeFileSync(file, encoded('global', 'A'));
    let current = true;
    await expect(queryLifecycleDeletionStatus({
      readReceipt, realm: 'cn', identity: null, isCurrent: () => current,
      query: async receipt => {
        expect(receipt.realm).toBe('global');
        current = false;
        return status;
      },
    })).rejects.toMatchObject({ code: 'AUTH_FLOW_SUPERSEDED' });
  });
});

describe('contact change membership reads', () => {
  const owner = { realm: 'cn' as const, passportId: 'A', membershipId: 'member', epoch: 7 };
  const vault = { version: 2, resources: {}, passports: {
    '["cn","A"]': { realm: 'cn', passportId: 'A', memberships: [], accountRefreshToken: 'fixture' },
  } };
  const normal = JSON.stringify(vault);
  it.each([
    ['backup only', normal, '.bak', true],
    ['damaged JSON', '{', '', false],
    ['unreadable', 'undecipherable', '', false],
    ['wrong realm', normal.replace('"realm":"cn"', '"realm":"global"'), '', false],
    ['wrong passport', normal.replace('"passportId":"A"', '"passportId":"B"'), '', false],
    ['logged out', normal, '', false],
    ['unreadable tombstone', normal, '', false],
    ['invalid tombstone key', normal, '', false],
    ['invalid timestamp', JSON.stringify({ ...vault, signedOutAt: 'bad' }), '', false],
  ] as const)('reads %s without modifying the vault or tombstone', (_name, content, suffix, available) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contact-read-'));
    try {
      fs.writeFileSync(path.join(dir, 'vault' + suffix), content);
      if (_name === 'logged out') fs.writeFileSync(path.join(dir, 'logout.bak'), JSON.stringify({ version: 1, accountKeys: ['["cn","member"]'] }));
      if (_name === 'invalid tombstone key') fs.writeFileSync(path.join(dir, 'logout'), JSON.stringify({ version: 1, accountKeys: [''] }));
      if (_name === 'unreadable tombstone') fs.writeFileSync(path.join(dir, 'logout'), 'undecipherable');
      const read = (name: string) => readAtomicSafeRecord({
        filepath: path.join(dir, name), isEncryptionAvailable: () => true,
        readFileUtf8: file => fs.readFileSync(file, 'utf8'), decryptBase64: bytes => {
          if (bytes === 'undecipherable') throw new Error('fixture codec');
          return bytes;
        },
      });
      const snapshot = () => fs.readdirSync(dir).sort().map(name => {
        const file = path.join(dir, name);
        const stat = fs.statSync(file, { bigint: true });
        return [name, stat.ino, stat.mtimeNs, fs.readFileSync(file)];
      });
      const before = snapshot();
      expect(readLifecycleContactSession(owner, () => read('vault'), () => read('logout'))).toEqual(
        available ? { realm: 'cn', passportId: 'A', epoch: 7 } : null,
      );
      expect(snapshot()).toEqual(before);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
