import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { acquireApprovalLockSync } from '../ghostApprovalLock';
import { LedgerBusy } from '../../plugin-market/ledgerWriteLock';

let workDir: string;

beforeEach(() => {
  workDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-approval-lock-')));
});

afterEach(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
});

function lockFiles(dir: string): string[] {
  const lockDir = path.join(dir, '.plugin-approval-locks');
  if (!fs.existsSync(lockDir)) return [];
  return fs.readdirSync(lockDir).filter(name => name.endsWith('.sqlite'));
}

const caseInsensitiveVolume = (() => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), 'ghost-approval-case-'));
  try {
    fs.mkdirSync(path.join(probe, 'CaseProbe'));
    return fs.existsSync(path.join(probe, 'caseprobe'));
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
})();

const symlinkedTmpBase = (() => {
  const real = fs.realpathSync.native(os.tmpdir());
  if (!real.startsWith('/private/var/')) return null;
  const alternate = real.replace('/private/var/', '/var/');
  return fs.existsSync(alternate) ? alternate : null;
})();

describe('ghost approval lock path', () => {
  it.skipIf(process.platform === 'win32')('creates the lock directory without group or other access', () => {
    const root = path.join(workDir, 'Receipts');
    const lock = acquireApprovalLockSync(root, 'hello');
    try {
      const lockDir = path.join(workDir, '.plugin-approval-locks');
      expect(fs.statSync(lockDir).mode & 0o777).toBe(0o700);
    } finally {
      lock[Symbol.dispose]();
    }
  });

  it.skipIf(!caseInsensitiveVolume)('shares one lock file when the approval root is created with a different case', () => {
    const upper = path.join(workDir, 'Receipts');
    const lower = path.join(workDir, 'receipts');
    const lock = acquireApprovalLockSync(upper, 'hello');
    try {
      expect(fs.existsSync(upper)).toBe(false);
      fs.mkdirSync(lower);
      expect(() => acquireApprovalLockSync(upper, 'hello')).toThrow(LedgerBusy);
      expect(() => acquireApprovalLockSync(lower, 'hello')).toThrow(LedgerBusy);
      expect(lockFiles(workDir)).toHaveLength(1);
    } finally {
      lock[Symbol.dispose]();
    }
  });

  it.skipIf(!symlinkedTmpBase)('shares one lock file across a symlinked parent path', () => {
    const realTmp = fs.realpathSync.native(os.tmpdir());
    const alternateWorkDir = symlinkedTmpBase! + workDir.slice(realTmp.length);
    const realRoot = path.join(workDir, 'Receipts');
    const alternateRoot = path.join(alternateWorkDir, 'Receipts');
    const lock = acquireApprovalLockSync(realRoot, 'hello');
    try {
      expect(fs.existsSync(realRoot)).toBe(false);
      fs.mkdirSync(realRoot, { recursive: true });
      expect(() => acquireApprovalLockSync(alternateRoot, 'hello')).toThrow(LedgerBusy);
      expect(lockFiles(workDir)).toHaveLength(1);
    } finally {
      lock[Symbol.dispose]();
    }
  });
});
