import { describe, expect, it } from 'vitest';
import { projectDeltaMask, receiveProjectDelta } from '../projectDeltaCore.js';
import type { snapshotWorkspace } from '../workspace.js';
import { buildPeerAttachmentRef } from '@cindy/device-link';

function fixture(): Awaited<ReturnType<typeof snapshotWorkspace>> {
  const regular = { kind: 'file' as const, mode: 0o600, hash: 'b'.repeat(64) };
  const directory = { kind: 'directory' as const, mode: 0o700, hash: '' };
  return {
    version: 1, skipped: [], unpackedBytes: 100, key: Buffer.alloc(32).toString('base64'),
    archive: {
      file: 'a.tar.gz.enc', iv: 'A'.repeat(16), tag: Buffer.alloc(16).toString('base64'),
      encryptedKey: '', files: { 'b/file': regular, a: regular, b: directory, '.env': regular },
    },
  };
}
const part = { size: 100, sha256: 'c'.repeat(64) };
const reply = {
  file: { ...part, ref: buildPeerAttachmentRef({ ...part, ticket: 'd817728e-60bf-4145-bac7-c651195550e0' }) },
  iv: 'B'.repeat(16), tag: Buffer.alloc(16,1).toString('base64'),
};

describe('scoped delta requests', () => {
  it('selects frozen entries by sorted index and restores parents without extra files', () => {
    const snapshot = fixture();
    const mask = projectDeltaMask(snapshot, ['b/file']);
    expect(mask).toBe('CA==');
    const delta = receiveProjectDelta(snapshot, mask, reply);
    expect(Object.keys(delta.snapshot.archive.files).sort()).toEqual(['b','b/file']);
    expect(snapshot.archive.files).toHaveProperty('a');
    expect(delta.snapshot.archive.iv).not.toBe(snapshot.archive.iv);
    expect(delta.file).toEqual(reply.file);
  });
  it('rejects unknown names, empty masks, noncanonical encoding, padding bits and reused IVs', () => {
    const snapshot = fixture();
    for (const missing of [[], ['../outside'], ['unapproved']])
      expect(() => projectDeltaMask(snapshot, missing)).toThrow();
    for (const mask of ['AA==','AQAA','Af==','/w==','../b'])
      expect(() => receiveProjectDelta(snapshot, mask, reply)).toThrow();
    expect(() => receiveProjectDelta(snapshot, 'CA==', { ...reply, iv: snapshot.archive.iv })).toThrow();
    expect(() => receiveProjectDelta(snapshot, 'CA==', { ...reply, tag: 'invalid' })).toThrow();
  });
});
