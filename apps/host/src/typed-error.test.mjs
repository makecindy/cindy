import assert from 'node:assert/strict';
import test from 'node:test';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { AdmissionError as StandaloneAdmissionError } from '@cindy/maker-core/handover-error';
import { findHostIpcEntry, HOST_IPC_ENTRIES, hostIpcFingerprint } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcRoute } from './ipc-route.mjs';
import { parseTypedError, typedErrorStatus } from './typed-error.mjs';

const CHANNEL = 'ghosts:legacy-recovery-status';
const WRITE_CHANNEL = 'ghosts:retry-legacy-recovery';
const ENTRY = findHostIpcEntry(CHANNEL);
const WRITE_ENTRY = findHostIpcEntry(WRITE_CHANNEL);
const OTHERS = HOST_IPC_ENTRIES.map(entry => entry.channel).filter(channel => channel !== CHANNEL);
const WRITE_OTHERS = HOST_IPC_ENTRIES.map(entry => entry.channel).filter(channel => channel !== WRITE_CHANNEL);
const OWNER = { dataOwnerId: 'owner-1', ownerGeneration: 1 };

test('AdmissionError classifies to 409 PRECONDITION_FAILED while spoofed or untyped errors remain null', () => {
  assert.strictEqual(AdmissionError, StandaloneAdmissionError);
  const codes = [
    'HANDOVER_UNVERIFIED',
    'WRITER_STILL_RUNNING',
    'HOST_PROFILE_ADOPTED',
    'WRITER_RESTART_REQUIRED',
    'WRITER_UPGRADE_REQUIRED',
  ];
  for (const code of codes) {
    const error = new AdmissionError(code);
    assert.equal(error.name, 'AdmissionError');
    assert.equal(error.code, code);
    const parsed = parseTypedError(error);
    assert.deepEqual(parsed, { code: 'PRECONDITION_FAILED', message: error.message });
    assert.equal(typedErrorStatus(parsed.code), 409);
  }
  assert.equal(parseTypedError(Object.assign(new Error('HANDOVER_UNVERIFIED: spoofed'), { code: 'HANDOVER_UNVERIFIED' })), null);
  assert.equal(parseTypedError(new Error('/private/path/db.sqlite is locked')), null);
});

test('Host IPC route maps AdmissionError to 409 PRECONDITION_FAILED instead of 500 INTERNAL', async () => {
  const outcomes = [];
  const route = createHostIpcRoute({
    instanceId: 'host-admission',
    readOwnerStamp: () => OWNER,
    assertWritable() {},
    unsupported: OTHERS,
    bindings: {
      [CHANNEL]: () => { throw new AdmissionError('HANDOVER_UNVERIFIED'); },
    },
    log(event) { outcomes.push(event.outcome); },
  });
  const reply = await route.handle({
    caller: 'local-api:test',
    trustedNativeClient: true,
    channel: CHANNEL,
    body: { args: [], owner: OWNER },
    headers: {
      'x-cindy-host-instance': 'host-admission',
      'x-cindy-ipc-contract': hostIpcFingerprint(ENTRY),
    },
  });
  assert.equal(reply.status, 409);
  assert.equal(reply.body.ok, false);
  assert.equal(reply.body.error.code, 'PRECONDITION_FAILED');
  assert.match(reply.body.error.message, /HANDOVER_UNVERIFIED/);
  assert.deepEqual(outcomes, ['PRECONDITION_FAILED']);
});

test('Host IPC route maps assertWritable AdmissionError to 409 PRECONDITION_FAILED', async () => {
  const outcomes = [];
  const route = createHostIpcRoute({
    instanceId: 'host-admission-write',
    readOwnerStamp: () => OWNER,
    assertWritable() { throw new AdmissionError('WRITER_STILL_RUNNING'); },
    unsupported: WRITE_OTHERS,
    bindings: {
      [WRITE_CHANNEL]: () => ({ state: 'none', legacyPluginCount: 0, canRetry: false }),
    },
    log(event) { outcomes.push(event.outcome); },
  });
  const reply = await route.handle({
    caller: 'local-api:test',
    trustedNativeClient: true,
    channel: WRITE_CHANNEL,
    body: { args: [], owner: OWNER },
    headers: {
      'x-cindy-host-instance': 'host-admission-write',
      'x-cindy-ipc-contract': hostIpcFingerprint(WRITE_ENTRY),
    },
  });
  assert.equal(reply.status, 409);
  assert.equal(reply.body.ok, false);
  assert.equal(reply.body.error.code, 'PRECONDITION_FAILED');
  assert.match(reply.body.error.message, /WRITER_STILL_RUNNING/);
  assert.deepEqual(outcomes, ['PRECONDITION_FAILED']);
});
