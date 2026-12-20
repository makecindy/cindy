import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { enterLegacyWriter, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { acquirePendingBetaProfile, assertBetaRecoveryAdmission } from '../betaRecoveryAdmission';

let root: string;
let file: string;
let ledger: string;
let lease: ReturnType<typeof acquirePendingBetaProfile>;

const reader = `
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.argv[1]);
  try {
    db.exec('BEGIN');
    db.prepare('SELECT name FROM sqlite_schema').all();
    if (process.send) {
      process.send('held');
      process.once('message', () => { db.close(); process.disconnect(); });
    } else { db.close(); process.stdout.write('free'); }
  } catch (error) {
    if (error.errcode !== 5) throw error;
    process.stdout.write('busy');
  }
`;

function checkPeer() {
  return execFileSync(process.execPath, ['-e', reader, ledger], { windowsHide: true, encoding: 'utf8' });
}

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exclusive-')));
  file = path.join(root, 'cindy-local-v1.db');
  ledger = path.join(root, WRITER_ADMISSION_LEDGER_FILE);
});

afterEach(() => {
  lease?.release();
  lease = undefined;
  fs.rmSync(root, { recursive: true, force: true });
});

it('does not create a ledger or change normal shared admission without a pending recovery', () => {
  expect(acquirePendingBetaProfile(root)).toBeUndefined();
  expect(fs.readdirSync(root)).toEqual([]);
  const normal = enterLegacyWriter(root);
  try {
    expect(checkPeer()).toBe('free');
    fs.writeFileSync(file + '.beta-restore', 'pending');
    expect(() => acquirePendingBetaProfile(root)).toThrow('WRITER_STILL_RUNNING');
    expect(() => assertBetaRecoveryAdmission(file)).toThrow();
  } finally {
    normal.release();
  }
});

it('refuses a still-running client and excludes other processes until recovery exits', async () => {
  fs.writeFileSync(file + '.beta-restore', 'pending');
  const peer = spawn(process.execPath, ['-e', reader, ledger], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true });
  try {
    expect((await once(peer, 'message'))[0]).toBe('held');
    expect(() => acquirePendingBetaProfile(root)).toThrow('WRITER_STILL_RUNNING');
  } finally {
    if (peer.connected) peer.send('exit');
    if (peer.exitCode === null) await once(peer, 'exit');
  }
  lease = acquirePendingBetaProfile(root);
  assertBetaRecoveryAdmission(file);
  expect(() => assertBetaRecoveryAdmission(path.join(root, 'other', 'cindy-local-v1.db'))).toThrow();
  expect(checkPeer()).toBe('busy');
  expect(() => enterLegacyWriter(root)).toThrow('WRITER_STILL_RUNNING');
  lease!.release();
  expect(() => assertBetaRecoveryAdmission(file)).toThrow();
  expect(checkPeer()).toBe('free');
  expect(fs.statSync(ledger).size).toBe(0);
  expect(fs.readdirSync(root).sort()).toEqual([path.basename(file) + '.beta-restore', WRITER_ADMISSION_LEDGER_FILE]);
});

it('refuses Host profiles even with a pending recovery record', () => {
  fs.writeFileSync(file + '.beta-restore', 'pending');
  fs.writeFileSync(file + '.migration-runtime.json', JSON.stringify({ version: 2 }));
  expect(() => acquirePendingBetaProfile(root)).toThrow('HOST_PROFILE_ADOPTED');
  expect(() => assertBetaRecoveryAdmission(file)).toThrow();
});
