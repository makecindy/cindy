import { beforeEach, describe, expect, it, vi } from 'vitest';

const platform = vi.hoisted(() => ({ os: 'web' }));
const carPlay = vi.hoisted(() => ({ enabled: false }));
vi.mock('@/carplay/native', () => ({ native: carPlay }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'new-device' }));
const secureStore = vi.hoisted(() => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'after-first-device',
  getItemAsync: vi.fn(),
  setItemAsync: vi.fn(),
  deleteItemAsync: vi.fn(),
}));

vi.mock('react-native', () => ({ Platform: { get OS() { return platform.os; } } }));
vi.mock('expo-secure-store', () => secureStore);

describe('secureStorage', () => {
  const webItems = new Map<string, string>();

  beforeEach(() => {
    platform.os = 'web';
    carPlay.enabled = false;
    secureStore.getItemAsync.mockReset();
    secureStore.setItemAsync.mockReset();
    secureStore.deleteItemAsync.mockReset();
    webItems.clear();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => webItems.get(key) ?? null,
      setItem: (key: string, value: string) => webItems.set(key, value),
      removeItem: (key: string) => webItems.delete(key),
    });
  });

  it('uses web storage on web previews', async () => {
    const { deleteSecureItem, getSecureItem, setSecureItem } = await import('@/auth/secureStorage');

    await setSecureItem('k', 'v');
    await expect(getSecureItem('k')).resolves.toBe('v');
    await deleteSecureItem('k');
    await expect(getSecureItem('k')).resolves.toBeNull();
    expect(secureStore.setItemAsync).not.toHaveBeenCalled();
  });

  it('uses SecureStore on native platforms', async () => {
    platform.os = 'ios';
    secureStore.getItemAsync.mockResolvedValue('native-value');
    const { deleteSecureItem, getSecureItem, setSecureItem } = await import('@/auth/secureStorage');

    await expect(getSecureItem('k')).resolves.toBe('native-value');
    await setSecureItem('k', 'v');
    await deleteSecureItem('k');

    expect(secureStore.setItemAsync).toHaveBeenCalledWith('k', 'v');
    expect(secureStore.deleteItemAsync).toHaveBeenCalledWith('k');
  });

  it('stores only login credentials readable after first unlock', async () => {
    platform.os = 'ios';
    const store = secureStore as typeof secureStore & Record<string, unknown>;
    store.AFTER_FIRST_UNLOCK = 'after-first-unlock';
    store.WHEN_UNLOCKED_THIS_DEVICE_ONLY = 'this-device';
    const { setSecureItem } = await import('@/auth/secureStorage');

    await setSecureItem('login', 'v', { whileLocked: true });
    await setSecureItem('key', 'v', { thisDeviceOnly: true });

    expect(secureStore.setItemAsync).toHaveBeenNthCalledWith(1, 'login', 'v', { keychainAccessible: 'after-first-unlock' });
    expect(secureStore.setItemAsync).toHaveBeenNthCalledWith(2, 'key', 'v', { keychainAccessible: 'this-device' });
  });

  it('uses device-only background protection only for CarPlay connection slots', async () => {
    platform.os = 'ios'; carPlay.enabled = true;
    const { setSecureItem } = await import('@/auth/secureStorage');
    for (const key of ['xdt.mobile.deviceId', `cindy.agent-net.official.v2.${'a'.repeat(64)}`,
      `cindy.selfHostedRelay.credential.v2.${'b'.repeat(32)}`]) {
      await setSecureItem(key, 'existing-value', { thisDeviceOnly: true });
      expect(secureStore.setItemAsync).toHaveBeenLastCalledWith(key, 'existing-value', { keychainAccessible: 'after-first-device' });
    }
    for (const key of ['profile', 'cindy.agent-net.official.v2.invalid', `cindy.selfHostedRelay.credential.v2.${'b'.repeat(33)}`]) {
      await setSecureItem(key, 'v');
      expect(secureStore.setItemAsync).toHaveBeenLastCalledWith(key, 'v');
    }
    carPlay.enabled = false;
    await setSecureItem('xdt.mobile.deviceId', 'same');
    expect(secureStore.setItemAsync).toHaveBeenLastCalledWith('xdt.mobile.deviceId', 'same');
    carPlay.enabled = true; platform.os = 'android';
    await setSecureItem('xdt.mobile.deviceId', 'same');
    expect(secureStore.setItemAsync).toHaveBeenLastCalledWith('xdt.mobile.deviceId', 'same');
  });

  it('never replaces an existing device identity when its Keychain read fails and stores new ids device-only', async () => {
    platform.os = 'ios';
    const store = secureStore as typeof secureStore & Record<string, unknown>;
    store.WHEN_UNLOCKED_THIS_DEVICE_ONLY = 'this-device';
    const { ensureDeviceId } = await import('@/auth/deviceId');
    secureStore.getItemAsync.mockRejectedValueOnce(new Error('locked'));
    await expect(ensureDeviceId()).rejects.toThrow('locked');
    expect(secureStore.setItemAsync).not.toHaveBeenCalled();
    secureStore.getItemAsync.mockResolvedValueOnce('same-device');
    await expect(ensureDeviceId()).resolves.toBe('same-device');
    expect(secureStore.setItemAsync).not.toHaveBeenCalled();
    secureStore.getItemAsync.mockResolvedValueOnce(null);
    await expect(ensureDeviceId()).resolves.toBe('new-device');
    expect(secureStore.setItemAsync).toHaveBeenCalledWith('xdt.mobile.deviceId', 'new-device', { keychainAccessible: 'this-device' });
    carPlay.enabled = true;
    secureStore.getItemAsync.mockResolvedValueOnce(null);
    await expect(ensureDeviceId()).resolves.toBe('new-device');
    expect(secureStore.setItemAsync).toHaveBeenLastCalledWith('xdt.mobile.deviceId', 'new-device', { keychainAccessible: 'after-first-device' });
  });

});
