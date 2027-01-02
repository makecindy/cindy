import { hkdf } from '@noble/hashes/hkdf';
import { sha256 } from '@noble/hashes/sha256';
import { CryptoDigestAlgorithm, CryptoEncoding, digestStringAsync } from 'expo-crypto';
import { agentNetProofNow, transportModePayload, type DeviceCertificate, type TransportModeProof } from '@cindy/agent-net-protocol';
import type { DeviceSigner } from '@cindy/device-link';
import { fromBase64Url, toBase64Url, utf8 } from '@cindy/agent-net/portable';
import { getActiveSelfHostedRelay } from './selfHostedRelayRouting';
import { currentMobileAgentNetIdentity, currentMobileAgentNetModeIdentity, retryMobileAgentNetModeIdentity } from './agentNetIdentity';
import { getMobileAgentNetPreferences } from './agentNetPreferences';
import { MobileAgentNetEngine } from './agentNetNative';
import { mobileAgentNetIdentityRefused } from './agentNetRefusal';
import { mobileRelayAuthCrypto } from './relayAuthCrypto';
import { getOfficialAgentNetApiBaseUrl } from '@/config/env';

interface MobileDeviceKey { deviceId: string; base: string; sign(text: string): string; }
function mobileDeviceKey(): MobileDeviceKey | null {
  const route = getActiveSelfHostedRelay(), cached = currentMobileAgentNetIdentity();
  const signWith = (derive: () => Uint8Array) => (text: string): string => {
    const key = derive();
    try { return toBase64Url(mobileRelayAuthCrypto.ed25519Sign(key, utf8(text))); } finally { key.fill(0); }
  };
  if (route) {
    const signing = route.signing;
    return signing?.agentNet
      ? { deviceId: signing.deviceId, base: route.baseUrl, sign: signWith(() => fromBase64Url(signing.seed)) } : null;
  }
  const existing = currentMobileAgentNetModeIdentity(), held = cached ?? existing;
  if (!held) { retryMobileAgentNetModeIdentity(); return null; }
  return { deviceId: cached?.api.identity.deviceId ?? existing!.deviceId, base: getOfficialAgentNetApiBaseUrl() ?? '',
    sign: signWith(() => hkdf(sha256, fromBase64Url(held.seed), utf8(held.context), utf8('cindy-agent-net/device-signing/2'), 32)) };
}
export function mobileAgentNetTransportProof(peer: string, requestId: string): unknown {
  const preferences = getMobileAgentNetPreferences(), route = getActiveSelfHostedRelay();
  try {
    const key = mobileDeviceKey();
    if (!key) return undefined;
    const plain = { v: 2 as const, deviceId: key.deviceId, to: peer, requestId,
      enabled: preferences.ready && preferences.enabled && MobileAgentNetEngine.available() && !mobileAgentNetIdentityRefused()
        && (route ? !!route.signing?.agentNet : !!getOfficialAgentNetApiBaseUrl()), at: Date.now() };
    return { ...plain, signature: key.sign(transportModePayload(plain)) };
  } catch { return undefined; }
}
export const mobileDeviceSigner: DeviceSigner = {
  key() {
    const signing = getActiveSelfHostedRelay()?.signing;
    if (signing && signing.agentNet?.certificate?.deviceId !== signing.deviceId) return null;
    const key = mobileDeviceKey();
    return key && { deviceId: key.deviceId, now: () => agentNetProofNow(key.base), sign: key.sign };
  },
  digest: body => toBase64Url(sha256(utf8(body))),
  digestLarge: async body => (await digestStringAsync(CryptoDigestAlgorithm.SHA256, body, { encoding: CryptoEncoding.BASE64 }))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
};
export function verifyMobileAgentNetModeProof(certificate: DeviceCertificate, localDeviceId: string,
  requestId: string, value: unknown): value is TransportModeProof {
  if (!value || typeof value !== 'object') return false;
  const proof = value as TransportModeProof;
  if (Object.keys(proof).length !== 7 || proof.v !== 2 || proof.deviceId !== certificate.deviceId
    || proof.to !== localDeviceId || proof.requestId !== requestId || typeof proof.enabled !== 'boolean'
    || !Number.isSafeInteger(proof.at) || Math.abs(Date.now() - proof.at) > 90_000 || typeof proof.signature !== 'string') return false;
  try { return mobileRelayAuthCrypto.ed25519Verify(fromBase64Url(certificate.signingKey),
    utf8(transportModePayload(proof)), fromBase64Url(proof.signature)); } catch { return false; }
}
