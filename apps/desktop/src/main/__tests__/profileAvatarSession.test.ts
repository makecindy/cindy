import { expect, it, vi } from 'vitest';
import { createGhostProductionCallbacks } from '../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import { uploadPublicAsset } from '../ossPublicUpload.js';
import type { ProfileEditDeps } from '../profileEdit.js';

const bind = createGhostProductionCallbacks<{ profileEditDeps: ProfileEditDeps }>({
  source: new URL('../bootstrap-electron.ts', import.meta.url),
  variables: ['profileEditDeps'],
});

it.each([
  ['another account', 'cloud:b:2', false, 401, 'ACCOUNT_UNAVAILABLE', false],
  ['a new session for the same account', 'cloud:a:3', false, 401, 'ACCOUNT_UNAVAILABLE', false],
  ['a switch in progress', 'cloud:a:1', true, 401, 'ACCOUNT_UNAVAILABLE', false],
  ['the original session', 'cloud:a:1', false, 401, 'ACCOUNT_UNAVAILABLE', true],
  ['an unrelated 401', 'cloud:a:1', false, 401, 'UNAUTHORIZED', false],
  ['a different status', 'cloud:a:1', false, 403, 'ACCOUNT_UNAVAILABLE', false],
] as const)('avatar presign failure with %s', async (_, nextScope, switching, status, code, shouldSignOut) => {
  let scope = 'cloud:a:1';
  let pending = false;
  const reply = Promise.withResolvers<Response>();
  const invalidateSession = vi.fn();
  const fetch = vi.fn(() => reply.promise);
  const { profileEditDeps } = bind({
    activeOwnerScopeKey: () => scope,
    isAppSessionBoundaryPending: () => pending,
    authManager: { getAccessToken: () => 'fixture', invalidateSession },
    net: { fetch },
    getClientEndpoint: () => 'https://example.invalid',
    toSdrAvatarImage: vi.fn(),
    uploadPublicAsset,
  });

  const upload = profileEditDeps.uploadAvatar({ buffer: new Uint8Array([1]), mimeType: 'image/png' });
  expect(fetch).toHaveBeenCalledOnce();
  scope = nextScope;
  pending = switching;
  reply.resolve(Response.json({ error: { code } }, { status }));
  await expect(upload).resolves.toEqual({ ok: false, stage: 'presign', status, code });
  expect(invalidateSession.mock.calls).toEqual(shouldSignOut ? [['account-unavailable']] : []);
});
