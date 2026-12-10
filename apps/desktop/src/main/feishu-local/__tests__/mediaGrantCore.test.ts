import { describe, expect, it } from 'vitest';
import { assertManagedImageGrant, type ManagedMediaGrantDeps } from '../mediaGrantCore.js';

function deps(overrides: Partial<ManagedMediaGrantDeps> = {}): ManagedMediaGrantDeps {
  return {
    db: {} as ManagedMediaGrantDeps['db'],
    chatAttachmentOrigin: async () => null,
    hasRef: async () => false,
    hasGhostToolGrant: async () => false,
    ...overrides,
  };
}

const blobHash = 'a'.repeat(64);

describe('Feishu Local CLI managed image grant', () => {
  it('rejects a blob with no owner ledger origin or grant', async () => {
    const binding = { ownerKey: 'owner-b', assertCurrent: () => {} };
    await expect(assertManagedImageGrant({ blobHash }, binding, deps())).rejects.toThrow('MEDIA_NOT_GRANTED');
  });

  it('rejects a handoff without an owner binding', async () => {
    await expect(assertManagedImageGrant({ blobHash }, undefined, deps())).rejects.toThrow('MEDIA_OWNER_BINDING_REQUIRED');
  });

  it('rejects cached-image references without owner-bound blob provenance', async () => {
    const binding = { ownerKey: 'owner-b', assertCurrent: () => {} };
    await expect(assertManagedImageGrant({}, binding, deps())).rejects.toThrow('MEDIA_NOT_GRANTED');
  });

  it('accepts chat-provenance blobs and explicit owner ledger grants', async () => {
    const binding = { ownerKey: 'owner-a', assertCurrent: () => {} };
    await expect(assertManagedImageGrant({ blobHash }, binding, deps({
      chatAttachmentOrigin: async () => 'user',
    }))).resolves.toBeUndefined();
    await expect(assertManagedImageGrant({ blobHash }, binding, deps({
      hasRef: async () => true,
    }))).resolves.toBeUndefined();
    await expect(assertManagedImageGrant({ blobHash }, binding, deps({
      hasGhostToolGrant: async () => true,
    }))).resolves.toBeUndefined();
  });

  it('fails closed if the owner changes while ledger reads are pending', async () => {
    let owner = 'owner-a';
    const binding = {
      ownerKey: owner,
      assertCurrent: () => {
        if (owner !== 'owner-a') throw new Error('owner changed');
      },
    };
    await expect(assertManagedImageGrant({ blobHash }, binding, deps({
      chatAttachmentOrigin: async () => {
        owner = 'owner-b';
        return 'user';
      },
    }))).rejects.toThrow('MEDIA_OWNER_CHANGED');
  });
});
