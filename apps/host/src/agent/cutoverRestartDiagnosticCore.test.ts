import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { startupRecordFile } from '../../../desktop/src/main/profileStartupDiagnostics.js';
import {
  formatManagedCutoverRestartLine,
  managedCutoverRestartReason,
  recordManagedCutoverRestart,
} from './cutoverRestartDiagnosticCore.js';
import { sharedProfileFingerprint } from './retirement-coordinator.js';

function tempDirs(t: TestContext) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'cindy-cutover-diag-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const appData = join(root, 'app-data');
  const profile = join(root, 'private-profile-secret-path');
  mkdirSync(appData, { recursive: true });
  mkdirSync(profile, { recursive: true });
  writeFileSync(join(profile, 'settings.json'), '{"account":"secret@example.com"}');
  return { root, appData, profile };
}

test('records fixed-word sanitized exit-75 diagnostics outside the profile without altering its fingerprint', async t => {
  const { appData, profile } = tempDirs(t);
  const before = await sharedProfileFingerprint(profile);
  const error = new AdmissionError('WRITER_RESTART_REQUIRED', 'recheck-fingerprint');
  recordManagedCutoverRestart(appData, 'global', profile, 'start', error, new Date(0));
  const after = await sharedProfileFingerprint(profile);
  assert.equal(after, before);

  const file = startupRecordFile(appData, 'global');
  const content = readFileSync(file, 'utf8');
  assert.equal(
    content,
    `1970-01-01T00:00:00.000Z ${formatManagedCutoverRestartLine({ phase: 'start', adopted: 'false', reason: 'recheck-fingerprint' })}`,
  );
  assert.equal(content.includes('private-profile-secret-path'), false);
  assert.equal(content.includes('secret@example.com'), false);
});

test('falls back to unknown for untrusted or non-whitelisted reasons and never throws on I/O or adoption errors', t => {
  const { appData, profile } = tempDirs(t);
  const tampered = new AdmissionError('WRITER_RESTART_REQUIRED');
  Object.defineProperty(tampered, 'reason', { value: '/Users/alice/secret', configurable: true });
  assert.equal(managedCutoverRestartReason(tampered), 'unknown');
  assert.equal(managedCutoverRestartReason(new Error('raw /Users/alice/secret')), 'unknown');

  recordManagedCutoverRestart(appData, 'cn', profile, 'preflight', tampered, new Date(1000), () => {
    throw new Error('broken-profile-check /Users/alice/secret');
  });
  const file = startupRecordFile(appData, 'cn');
  const content = readFileSync(file, 'utf8');
  assert.equal(content, '1970-01-01T00:00:01.000Z [cindy] host-cutover exit=75 phase=preflight adopted=unknown reason=unknown\n');

  const blockedAppData = join(appData, 'blocked');
  mkdirSync(startupRecordFile(blockedAppData, 'global'), { recursive: true });
  assert.doesNotThrow(() =>
    recordManagedCutoverRestart(blockedAppData, 'global', profile, 'start', new AdmissionError('WRITER_RESTART_REQUIRED', 'await-quiet-timeout')));
});
