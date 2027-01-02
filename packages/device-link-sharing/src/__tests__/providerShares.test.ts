import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  createProviderShareService,
  type ProviderShareRepository,
  type ProviderShareTransaction,
  type StoredProviderShare,
  type StoredProviderShareLink,
  type StoredProviderShareRequest,
} from '../providerShares.js';

const sha256hex = (value: string) => createHash('sha256').update(value).digest('hex');

describe('createProviderShareService', () => {
  it('fails closed on idempotent xCreateRequest replay when tx.rotateApprovedRequestToken is absent', async () => {
    const nowMs = 1_700_000_000_000;
    const invitation = 'A'.repeat(43);
    const digest = sha256hex(invitation);
    const share: StoredProviderShare = {
      shareId: 'share-1',
      ownerAccountId: 'owner-1',
      hostDeviceId: 'host-dev-1',
      providerId: 'openai',
      providerLabel: 'OpenAI',
      deviceName: 'Mac',
      owner: { displayName: 'Owner', avatarUrl: null, region: 'global' },
      status: 'active',
      createdAt: nowMs - 10_000,
      members: [
        {
          memberId: 'member-1',
          guestKey: 'cn:guest-1',
          guest: { displayName: 'Guest', avatarUrl: null, region: 'cn' },
          status: 'active',
          version: 1,
          deviceIds: [],
          joinedAt: nowMs - 5_000,
        },
      ],
    };
    const link: StoredProviderShareLink = {
      digest,
      shareId: share.shareId,
      state: 'consumed',
      createdAt: nowMs - 6_000,
      expiresAt: nowMs + 60_000,
    };
    const existing: StoredProviderShareRequest = {
      requestId: 'req-1',
      linkDigest: digest,
      shareId: share.shareId,
      guestKey: 'cn:guest-1',
      guest: { displayName: 'Guest', avatarUrl: null, region: 'cn' },
      pairingCode: 'DIRECT',
      status: 'approved',
      requestTokenDigest: sha256hex('old-token'),
      memberId: 'member-1',
      createdAt: nowMs - 5_000,
      expiresAt: nowMs + 60_000,
      decidedAt: nowMs - 5_000,
    };
    const tx: ProviderShareTransaction = {
      getShare: async () => share,
      findActiveShare: async () => share,
      saveShareProfile: async () => {},
      saveMember: async () => {},
      getLink: async () => link,
      insertLink: async () => {},
      closeLink: async () => {},
      claimLink: async () => false,
      revokeLink: async () => false,
      getRequest: async () => existing,
      getRequestByLink: async () => existing,
      insertRequest: async () => {},
      decidePendingRequest: async () => false,
      rotatePendingRequestToken: async () => false,
    };
    const repo: ProviderShareRepository = {
      findShare: async () => share,
      findLink: async () => ({ ...link, ownerAccountId: share.ownerAccountId }),
      findRequest: async () => ({ ...existing, ownerAccountId: share.ownerAccountId }),
      findMember: async () => ({ shareId: share.shareId, ownerAccountId: share.ownerAccountId }),
      listOwnerShares: async () => [],
      listReceived: async () => [share],
      transaction: async (_owner, work) => work(tx),
      expire: async () => ({ links: 0, requests: 0 }),
      purge: async () => ({ links: 0, requests: 0 }),
      hasActiveMember: async () => true,
      saveGuestCredential: async () => {},
      findGuestCredential: async () => null,
    };
    const verifier = {
      verify: async () => { throw new Error('unused'); },
      inspect: async () => { throw new Error('unused'); },
    };
    const service = createProviderShareService(repo, {
      identityCards: verifier,
      crossRegion: { peerRegion: 'cn', identityCards: verifier },
      hostStatus: async () => ({ online: true, capabilities: ['provider-share'] }),
      hostCapability: 'provider-share',
      now: () => nowMs,
    });

    await expect(
      service.xCreateRequest(
        { guestKey: 'cn:guest-1', guest: { displayName: 'Guest', avatarUrl: null, region: 'cn' } },
        invitation,
      ),
    ).rejects.toMatchObject({ code: 'PROVIDER_SHARE_ALREADY_MEMBER' });
  });
});
