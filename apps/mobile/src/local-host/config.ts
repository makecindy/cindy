import { digestStringAsync, CryptoDigestAlgorithm } from 'expo-crypto';
import { getSecureItem, setSecureItem, deleteSecureItem } from '@/auth/secureStorage';
import { getActiveMobileSessionRealm, getMobileEndpointForRealm } from '@/config/env';
import type { useAuth } from '@/auth/AuthContext';
import { readPhoneModel, type PhoneModel } from './runtime';

type Auth = ReturnType<typeof useAuth>;

export async function phoneKey(scope: string) {
  return 'cindy.phone.' + await digestStringAsync(CryptoDigestAlgorithm.SHA256, scope);
}

export async function loadConfig(key: string): Promise<PhoneModel | null> {
  const raw = await getSecureItem(key);
  if (!raw) return null;
  const config: PhoneModel = JSON.parse(raw);
  if (!config.baseUrl && !config.apiKey && config.model.trim()) return config;
  return readPhoneModel(config, __DEV__);
}

export async function saveConfig(key: string, config: PhoneModel | null) {
  if (!config) return deleteSecureItem(key);
  await setSecureItem(key, JSON.stringify(config), { thisDeviceOnly: true });
}

export async function resolveModel(auth: Auth, config: PhoneModel, assertCurrent: () => void, signal: AbortSignal) {
  assertCurrent();
  if (config.baseUrl) return config;
  const baseUrl = getMobileEndpointForRealm(getActiveMobileSessionRealm(), 'modelAccessApiBaseUrl');
  const credentials = await auth.apiFetch<{ endpoint: string; apiKey: string }>('/api/model-access/credentials', {
    baseUrl, method: 'GET', cache: 'no-store', redirect: 'error', signal, assertCurrent,
  });
  assertCurrent();
  const model = readPhoneModel({ model: config.model, apiKey: credentials.apiKey,
    baseUrl: credentials.endpoint.replace(/\/+$/, '') + '/v1' });
  if (!model) throw new Error('INVALID_GATEWAY');
  return model;
}
