import { expect, it } from 'vitest';
import { deliverCloudDirectoryRead } from '../directoryDelivery';

it('drops an already resolved cloud directory reply when only the window realm changes', async () => {
  let realm = 'cn';
  const deliver = () => deliverCloudDirectoryRead(new AbortController().signal,
    () => ({ dataOwnerId: 'synthetic', ownerGeneration: 1 }), () => realm, async () => ['old-device']);
  const previous = deliver();
  realm = 'global';
  await expect(previous).rejects.toMatchObject({ code: 'CLOUD_SETTINGS_SCOPE_CHANGED' });
  await expect(deliver()).resolves.toEqual(['old-device']);
});
