import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  createDebugIdentityConfirmationStore,
  debugIdentityConfirmationFor,
  matchesDebugIdentityConfirmation,
  type DebugIdentityConfirmation,
} from '../debugIdentityConfirmations.js';

const APPROVAL = { state: 'approved' as const, revision: '11111111-1111-4111-8111-111111111111' };
const PACKAGE = 'a'.repeat(64);
const MANIFEST = 'b'.repeat(64);

const roots: string[] = [];

function storeFile(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'debug-identity-confirmations-'));
  roots.push(root);
  return path.join(root, 'plugin-identity', 'debug-confirmations.v1.json');
}

function confirmation(overrides: Partial<DebugIdentityConfirmation> = {}): DebugIdentityConfirmation {
  return {
    approvalRevision: `approved:${APPROVAL.revision}`,
    packageSha256: PACKAGE,
    rawManifestSha256: MANIFEST,
    hosts: ['api.example.com'],
    ...overrides,
  };
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('debug identity confirmation of a Forge copy', () => {
  it('binds the debug identity confirmation to the approval, package, manifest bytes and sorted identity hosts', () => {
    expect(debugIdentityConfirmationFor({
      approval: APPROVAL,
      packageSha256: PACKAGE,
      rawManifestSha256: MANIFEST,
      hosts: ['B.example.com', 'a.example.com', 'b.example.com'],
    })).toEqual(confirmation({ hosts: ['a.example.com', 'b.example.com'] }));
  });

  it.each([
    ['an unapproved install', { approval: { state: 'legacy-unapproved' as const } }],
    ['a missing package digest', { packageSha256: null }],
    ['a malformed manifest digest', { rawManifestSha256: 'not-a-digest' }],
    ['no identity hosts', { hosts: [] }],
  ])('records nothing for %s', (_name, change) => {
    expect(debugIdentityConfirmationFor({
      approval: APPROVAL,
      packageSha256: PACKAGE,
      rawManifestSha256: MANIFEST,
      hosts: ['api.example.com'],
      ...change,
    })).toBeNull();
  });

  it('matches only an identical binding', () => {
    expect(matchesDebugIdentityConfirmation(confirmation(), confirmation())).toBe(true);
    for (const change of [
      { approvalRevision: 'approved:22222222-2222-4222-8222-222222222222' },
      { packageSha256: 'c'.repeat(64) },
      { rawManifestSha256: 'd'.repeat(64) },
      { hosts: ['api.example.com', 'second.example.com'] },
    ]) {
      expect(matchesDebugIdentityConfirmation(confirmation(), confirmation(change))).toBe(false);
    }
    expect(matchesDebugIdentityConfirmation(null, confirmation())).toBe(false);
    expect(matchesDebugIdentityConfirmation(confirmation(), null)).toBe(false);
  });
});

describe('debug identity confirmation store', () => {
  it('records, reads and clears a confirmation per plugin instance in an owner-only file', () => {
    const file = storeFile();
    const store = createDebugIdentityConfirmationStore(() => file);
    expect(store.read('_ns__local__plugin-a')).toBeNull();
    store.record('_ns__local__plugin-a', confirmation({ hosts: ['API.example.com'] }));
    store.record('_ns__local__plugin-b', confirmation({ packageSha256: 'e'.repeat(64) }));
    expect(store.read('_ns__local__plugin-a')).toEqual(confirmation());
    expect(store.read('_ns__local__plugin-b')?.packageSha256).toBe('e'.repeat(64));
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    store.clear('_ns__local__plugin-a');
    expect(store.read('_ns__local__plugin-a')).toBeNull();
    expect(store.read('_ns__local__plugin-b')).not.toBeNull();
  });

  it('treats a damaged, foreign or tampered record as no confirmation', () => {
    const file = storeFile();
    const store = createDebugIdentityConfirmationStore(() => file);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{not json');
    expect(store.read('_ns__local__plugin-a')).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ version: 2, entries: { '_ns__local__plugin-a': confirmation() } }));
    expect(store.read('_ns__local__plugin-a')).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ version: 1, entries: {
      '_ns__local__plugin-a': { ...confirmation(), packageSha256: 'short' },
      '_ns__local__plugin-b': { ...confirmation(), hosts: [] },
    } }));
    expect(store.read('_ns__local__plugin-a')).toBeNull();
    expect(store.read('_ns__local__plugin-b')).toBeNull();
    store.record('_ns__local__plugin-c', confirmation());
    expect(store.read('_ns__local__plugin-c')).toEqual(confirmation());
  });
});
