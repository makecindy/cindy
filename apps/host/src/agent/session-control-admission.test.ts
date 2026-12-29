import assert from 'node:assert/strict';
import test from 'node:test';
import { captureProfileReadLease, type SessionControlAdmission } from './session-control-admission.ts';

type Lease = NonNullable<ReturnType<SessionControlAdmission['current']>>;
const PROFILE = '/profile';
const leaseOf = (profile: string, assertCurrent = () => {}) => ({ profile, assertCurrent }) as unknown as Lease;
const admissionOf = (current: () => Lease | null) => ({ profile: PROFILE, current }) as unknown as SessionControlAdmission;
const changed = /Host profile ownership changed/;

test('a Host that never took a profile over from Desktop can read, until a handover appears', () => {
  let admission: SessionControlAdmission | null | undefined;
  const check = captureProfileReadLease(() => admission, PROFILE);
  assert.doesNotThrow(check);
  admission = null;
  assert.doesNotThrow(check);
  admission = admissionOf(() => leaseOf(PROFILE));
  assert.throws(check, changed);
});

test('a Host holding a handed over profile reads only with that same current lease', () => {
  let lease: Lease | null = leaseOf(PROFILE);
  const admission = admissionOf(() => lease);
  const check = captureProfileReadLease(() => admission, PROFILE);
  assert.doesNotThrow(check);
  lease = leaseOf(PROFILE);
  assert.throws(check, changed);
  lease = null;
  assert.throws(check, changed);
  assert.throws(() => captureProfileReadLease(() => admission, PROFILE), changed);
  lease = leaseOf('/another-profile');
  assert.throws(() => captureProfileReadLease(() => admission, PROFILE), changed);
  lease = leaseOf(PROFILE, () => { throw new Error('lease ended'); });
  assert.throws(() => captureProfileReadLease(() => admission, PROFILE), /lease ended/);
});
