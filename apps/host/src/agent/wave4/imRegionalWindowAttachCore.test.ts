import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import test from 'node:test';
import { createHostWindowKeyBinding } from './runtimeOwners.js';
import { createRegionalWindowAttach } from './imRegionalWindowAttachCore.js';
import type { RegionalInputs, RegionalTerm } from './imRegionalRuntimeCore.js';

function fakeRegional(label: string, bound: string[]): RegionalInputs {
  return {
    captureTerm: () => ({ label }) as unknown as RegionalTerm,
    bindStartup: () => { bound.push(label); },
    runtime: { label } as never,
    transports: { label } as never,
    registration: { label } as never,
    personal: { label } as never,
    adopt: (() => label) as never,
  };
}

test('regional window attach refuses before a window key, attaches on late registration, and drains the old window before a new key is offered', async () => {
  const windowKey = createHostWindowKeyBinding();
  const events: string[] = [];
  const bound: string[] = [];
  let current = true;
  const attach = createRegionalWindowAttach({
    readKey: windowKey.read,
    current: () => current,
    attach(key: KeyObject) {
      const label = `offer-${events.filter(e => e.startsWith('attach')).length + 1}`;
      events.push(`attach:${label}:${key.export({ format: 'der', type: 'spki' }).toString('base64url').slice(-8)}`);
      return { regional: fakeRegional(label, bound) };
    },
    async retire() {
      events.push('retire:start');
      await Promise.resolve();
      events.push('retire:done');
    },
    warn: message => events.push(`warn:${message}`),
  });
  const off = windowKey.subscribe(() => { void attach.reconcile(); });

  attach.start();
  assert.equal(attach.attached(), false);
  assert.throws(() => attach.regional.captureTerm!(), /Regional IM not active/);
  assert.throws(() => attach.regional.personal, /Regional IM not active/);
  const startTeam = async () => {};
  attach.regional.bindStartup!(startTeam);
  assert.throws(() => attach.regional.bindStartup!(startTeam), /Regional IM not active/);

  const first = generateKeyPairSync('ed25519').publicKey;
  assert.equal(windowKey.bind(first), true);
  await attach.reconcile();
  assert.equal(attach.attached(), true);
  assert.deepEqual(bound, ['offer-1']);
  assert.equal((attach.regional.captureTerm!() as unknown as { label: string }).label, 'offer-1');

  assert.equal(windowKey.bind(first), true);
  await attach.reconcile();
  assert.equal(events.filter(e => e.startsWith('attach')).length, 1);

  const second = generateKeyPairSync('ed25519').publicKey;
  assert.equal(windowKey.bind(second), true);
  await attach.reconcile();
  assert.deepEqual(events.slice(1).map(e => e.split(':').slice(0, 2).join(':')), ['retire:start', 'retire:done', 'attach:offer-2']);
  assert.deepEqual(bound, ['offer-1', 'offer-2']);
  assert.equal((attach.regional.captureTerm!() as unknown as { label: string }).label, 'offer-2');

  current = false;
  assert.equal(windowKey.bind(first), true);
  await attach.reconcile();
  assert.equal(attach.attached(), false);
  assert.throws(() => attach.regional.captureTerm!(), /Regional IM not active/);
  assert.equal(events.filter(e => e.startsWith('attach')).length, 2);

  current = true;
  await attach.close();
  assert.equal(windowKey.bind(second), true);
  await attach.reconcile();
  assert.equal(attach.attached(), false);
  assert.equal(events.filter(e => e.startsWith('attach')).length, 2);
  off();
});
