import assert from 'node:assert/strict';
import test from 'node:test';
import { removeCustomMcpToken, writeCustomMcpToken } from './customMcpTokenMutation.ts';

test('restores raw ciphertext on rollback and skips writes while the profile is held', () => {
  const files = new Map<string, string>([['key', 'old-cipher']]);
  let writable = true;
  let current = true;
  const failures: string[] = [];
  const credentials = {
    read() { throw new Error('decrypt failed'); },
    readCiphertext: (key: string) => files.get(key) ?? null,
    writeCiphertext: (key: string, ciphertext: string, assertCommit?: () => void) => {
      assertCommit?.();
      files.set(key, ciphertext);
    },
    write: (key: string, value: string, assertCommit?: () => void) => {
      assertCommit?.();
      files.set(key, `enc:${value}`);
    },
    remove: (key: string, assertCommit?: () => void) => {
      assertCommit?.();
      files.delete(key);
    },
  };
  const deps = {
    credentials,
    assertCurrent() { if (!current) throw new Error('owner'); },
    assertWritable() { if (!writable) throw new Error('held'); },
    onFailure: (operation: 'write' | 'remove', stage: string, reason: string) => {
      failures.push(`${operation}:${stage}:${reason}`);
    },
  };
  const rollback = writeCustomMcpToken(deps, 'key', 'new');
  assert.ok(rollback);
  assert.equal(files.get('key'), 'enc:new');
  writable = false;
  assert.equal(rollback(), false);
  assert.equal(files.get('key'), 'enc:new');
  assert.deepEqual(failures, ['write:rollback:rollback_failed']);
  writable = true;
  current = false;
  assert.equal(rollback(), false);
  assert.equal(files.get('key'), 'enc:new');
  current = true;
  assert.equal(rollback(), true);
  assert.equal(files.get('key'), 'old-cipher');
});

test('clears an unreadable token without decrypting and gates rollback restoration', () => {
  const files = new Map<string, string>([['key', 'corrupt-cipher']]);
  let writable = true;
  const failures: string[] = [];
  const credentials = {
    read() { throw new Error('decrypt failed'); },
    readCiphertext: (key: string) => files.get(key) ?? null,
    writeCiphertext: (key: string, ciphertext: string, assertCommit?: () => void) => {
      assertCommit?.();
      files.set(key, ciphertext);
    },
    remove: (key: string, assertCommit?: () => void) => {
      assertCommit?.();
      files.delete(key);
    },
  };
  const deps = {
    credentials,
    assertCurrent() {},
    assertWritable() { if (!writable) throw new Error('held'); },
    onFailure: (operation: 'write' | 'remove', stage: string, reason: string) => {
      failures.push(`${operation}:${stage}:${reason}`);
    },
  };
  const rollback = removeCustomMcpToken(deps, 'key');
  assert.ok(rollback);
  assert.equal(files.has('key'), false);
  rollback();
  assert.equal(files.get('key'), 'corrupt-cipher');

  writable = false;
  const heldRollback = removeCustomMcpToken(deps, 'key');
  assert.equal(heldRollback, null);
  assert.equal(files.get('key'), 'corrupt-cipher');

  writable = true;
  const rollback2 = removeCustomMcpToken(deps, 'key');
  assert.ok(rollback2);
  writable = false;
  assert.equal(rollback2(), false);
  assert.equal(files.has('key'), false);
  assert.deepEqual(failures, ['remove:store:remove_failed', 'remove:rollback:rollback_failed']);
});

test('does not remove a token when its raw snapshot cannot be read', () => {
  const failures: string[] = [];
  let removed = false;
  const credentials = {
    read: () => { throw new Error('decrypt failed'); },
    readCiphertext: () => { throw new Error('read failed'); },
    remove: () => { removed = true; return true; },
  };
  const deps = {
    credentials,
    assertCurrent() {},
    assertWritable() {},
    onFailure: (operation: 'write' | 'remove', stage: string, reason: string) => {
      failures.push(`${operation}:${stage}:${reason}`);
    },
  };
  assert.equal(removeCustomMcpToken(deps, 'key'), null);
  assert.equal(removed, false);
  assert.deepEqual(failures, ['remove:snapshot:read_failed']);
});
test('restores the snapshot when a partial write throws and reports unrestored failure', () => {
  const files = new Map<string, string>([['key', 'old-cipher']]);
  let failRestore = false;
  const failures: string[] = [];
  const credentials = {
    read() { throw new Error('decrypt failed'); },
    readCiphertext: (key: string) => files.get(key) ?? null,
    writeCiphertext: (key: string, ciphertext: string, assertCommit?: () => void) => {
      assertCommit?.();
      if (failRestore) throw new Error('restore failed');
      files.set(key, ciphertext);
    },
    write: (key: string) => {
      files.set(key, 'new-partial-cipher');
      throw new Error('post-rename failure');
    },
  };
  const deps = {
    credentials,
    assertCurrent() {},
    assertWritable() {},
    onFailure: (operation: 'write' | 'remove', stage: string, reason: string) => {
      failures.push(`${operation}:${stage}:${reason}`);
    },
  };
  assert.equal(writeCustomMcpToken(deps, 'key', 'new'), null);
  assert.equal(files.get('key'), 'old-cipher');
  assert.deepEqual(failures, ['write:store:write_failed']);

  failRestore = true;
  assert.throws(() => writeCustomMcpToken(deps, 'key', 'new'), /MCP_TOKEN_RESTORE_FAILED/);
  assert.equal(files.get('key'), 'new-partial-cipher');
  assert.deepEqual(failures, ['write:store:write_failed', 'write:store:write_failed', 'write:rollback:rollback_failed']);
});

