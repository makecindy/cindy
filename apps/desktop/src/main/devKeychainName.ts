import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';

export const KEYCHAIN_IDENTITY_MARKER_FILE = 'keychain-identity';
export const ISOLATED_AUTH_LAUNCH_PROOF_FILE = '.isolated-auth-launch-proof.json';

export function isKeychainIdentityMarkerArtifact(entryName: string): boolean {
  if (entryName === KEYCHAIN_IDENTITY_MARKER_FILE) return true;
  return (
    entryName.startsWith(`${KEYCHAIN_IDENTITY_MARKER_FILE}.`) && entryName.endsWith('.tmp')
  );
}

export function isDevProfileFreshnessArtifact(entryName: string): boolean {
  if (isKeychainIdentityMarkerArtifact(entryName)) return true;
  if (entryName === ISOLATED_AUTH_LAUNCH_PROOF_FILE) return true;
  return (
    entryName.startsWith(`${ISOLATED_AUTH_LAUNCH_PROOF_FILE}.`) && entryName.endsWith('.tmp')
  );
}

export type KeychainMarkerRead =
  | { kind: 'present'; value: string }
  | { kind: 'absent' }
  | { kind: 'unreadable' };

export interface KeychainIdentityIo {
  readMarker(): KeychainMarkerRead;
  claimMarker(name: string): 'claimed' | 'exists' | 'error';
  profileHasData(): boolean;
  flushProfileDir(): boolean;
}

export type DevKeychainDecision =
  | { kind: 'rename'; appName: string }
  | { kind: 'keep-default' }
  | { kind: 'abort'; reason: string };

function interpretMarker(
  read: KeychainMarkerRead,
  devName: string,
  defaultName: string,
  io: KeychainIdentityIo,
): DevKeychainDecision | null {
  if (read.kind === 'unreadable') {
    return { kind: 'abort', reason: '身份标记读取失败(非 ENOENT)' };
  }
  if (read.kind === 'present') {
    const complete = read.value.endsWith('\n')
      ? read.value.slice(0, -1).replace(/\r$/, '')
      : null;
    if (complete === devName || complete === defaultName) {
      if (!io.flushProfileDir()) {
        return { kind: 'abort', reason: '身份标记持久化确认失败' };
      }
      return complete === devName
        ? { kind: 'rename', appName: devName }
        : { kind: 'keep-default' };
    }
    return {
      kind: 'abort',
      reason:
        `身份标记内容不可识别(${Buffer.byteLength(read.value, 'utf8')} 字节,` +
        `${read.value.endsWith('\n') ? '有' : '无'}终止换行)`,
    };
  }
  return null;
}

export function resolveDevKeychainDecision(input: {
  isPackaged: boolean;
  isolated: boolean;
  hasDirOverride: boolean;
  io: KeychainIdentityIo;
}): DevKeychainDecision {
  if (input.isPackaged || !input.hasDirOverride) return { kind: 'keep-default' };
  const devName = BRAND_IDENTITY.executableNameByRegion.dev;
  const defaultName = BRAND_IDENTITY.executableName;
  const claimName = input.isolated ? devName : defaultName;
  const decisionFor = (name: string): DevKeychainDecision =>
    name === devName ? { kind: 'rename', appName: devName } : { kind: 'keep-default' };

  const first = interpretMarker(input.io.readMarker(), devName, defaultName, input.io);
  if (first !== null) return first;

  if (input.io.profileHasData()) {
    const recheck = interpretMarker(input.io.readMarker(), devName, defaultName, input.io);
    return recheck ?? { kind: 'keep-default' };
  }

  const claim = input.io.claimMarker(claimName);
  if (claim === 'claimed') return decisionFor(claimName);
  if (claim === 'exists') {
    const winner = interpretMarker(input.io.readMarker(), devName, defaultName, input.io);
    return winner ?? { kind: 'abort', reason: '认领竞态后身份标记消失' };
  }
  return { kind: 'abort', reason: '身份标记认领失败(非竞态)' };
}
