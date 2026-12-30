import { GHOST_SECRET_VALUE_MAX_CHARS } from '../../../shared/ghost.js';
import { GHOST_SAVED_CREDENTIAL_MARKER, ghostSavedCredentialReferenceKey } from '../../../shared/pluginAccountReuse.js';
import { credentialErrorCode } from '../../secrets/ghostSecretStoreCore.js';
import { GhostKvError } from '../ghostKvStore.js';
import { assertGhostProtocolTargetCurrent, GhostProtocolTargetChangedError } from './ghostProtocolTargetGuard.js';

export { GHOST_SECRET_VALUE_MAX_CHARS };

export interface GhostSecretsRequestOutcome {
  status: number;
  body?: string;
}

export interface GhostSecretsVault {
  saved(instanceKey: string, secretKey: string): boolean;
  tail(instanceKey: string, secretKey: string): string | null;
  store(instanceKey: string, secretKey: string, value: string): boolean;
  remove(instanceKey: string, secretKey: string): void;
}

export async function handleGhostSecretsRequest(args: {
  method: string;
  pathname: string;
  readBodyText: () => Promise<string>;
  userSecretKeys: string[];
  identitySecretKeys?: string[];
  getLoginEmail?: () => string | null;
  managedSecretStates?: Array<{ key: string; saved: boolean }>;
  hostCredentialStates?: Array<{
    key: string;
    source: 'gh-cli';
    available: boolean;
    managedSetup?: boolean;
  }>;
  vault: GhostSecretsVault;
  ghostId: string;
  isCurrent?: () => boolean;
  onStored?: (secretKey: string) => void;
  checkSecretKeys?: string[];
  checkSecret?: (key: string, value: string) => Promise<GhostSecretsRequestOutcome>;
  log?: { warn(message: string, meta?: Record<string, unknown>): void };
}): Promise<GhostSecretsRequestOutcome> {
  const { method, pathname, readBodyText, userSecretKeys, vault, ghostId: instanceKey, log } = args;
  if (args.isCurrent?.() === false) return { status: 403 };
  const identityKeys = args.identitySecretKeys ?? [];
  const managedStates = args.managedSecretStates ?? [];
  const managedKeys = managedStates.map(({ key }) => key);
  const hostCredentialStates = new Map(
    (args.hostCredentialStates ?? []).map((state) => [state.key, state] as const),
  );

  if (pathname === '/secrets') {
    if (method !== 'GET') return { status: 405 };
    try {
      const userList = userSecretKeys.map((key) => {
        const saved = vault.saved(instanceKey, key);
        const tail = saved ? vault.tail(instanceKey, key) : null;
        const hostState = hostCredentialStates.get(key);
        const checkFields = args.checkSecretKeys?.includes(key) && args.checkSecret ? { checkSupported: true } : {};
        const hostFields = hostState
          ? {
              hostSource: hostState.source,
              hostAvailable: hostState.available,
              ...(hostState.managedSetup ? { hostManagedSetup: true } : {}),
            }
          : {};
        return tail ? { key, saved, tail, ...hostFields, ...checkFields } : { key, saved, ...hostFields, ...checkFields };
      });
      const email = identityKeys.length > 0 ? (args.getLoginEmail?.()?.trim() ?? '') : '';
      const identityList = identityKeys.map((key) =>
        email ? { key, saved: true, identity: email } : { key, saved: false },
      );
      const managedList = managedStates.map(({ key, saved }) => ({
        key,
        saved,
        managed: true,
      }));
      return { status: 200, body: JSON.stringify([...userList, ...identityList, ...managedList]) };
    } catch (err) {
      log?.warn('ghost secrets 状态回查失败', { instanceKey, stage: 'status-read', code: credentialErrorCode(err) });
      return { status: 500 };
    }
  }

  const checkMatch = /^\/secrets\/([a-z][a-z0-9_]{0,31})\/check$/.exec(pathname);
  if (checkMatch) {
    const key = checkMatch[1];
    if (!userSecretKeys.includes(key) || !args.checkSecretKeys?.includes(key) || !args.checkSecret) return { status: 404 };
    if (method !== 'POST') return { status: 405 };
    let input: unknown;
    try { input = JSON.parse(await readBodyText()); } catch { return { status: 400 }; }
    const value = input && typeof input === 'object' && !Array.isArray(input) ? (input as { value?: unknown }).value : undefined;
    if (typeof value !== 'string' || !value.trim()) return { status: 400 };
    if (value.length > GHOST_SECRET_VALUE_MAX_CHARS) return { status: 413 };
    if (args.isCurrent?.() === false) return { status: 403 };
    return args.checkSecret(key, value.trim());
  }

  const secretKey = pathname.slice('/secrets/'.length);
  if (!secretKey || secretKey.includes('/')) return { status: 404 };
  if (identityKeys.includes(secretKey) || managedKeys.includes(secretKey)) return { status: 405 };
  if (!userSecretKeys.includes(secretKey)) return { status: 404 };

  if (method === 'PUT' || method === 'POST') {
    let text: string;
    try {
      text = await readBodyText();
    } catch (err) {
      if (args.isCurrent?.() === false || err instanceof GhostProtocolTargetChangedError) return { status: 403 };
      if (err instanceof GhostKvError && err.code === 'TOO_LARGE') return { status: 413 };
      return { status: 400 };
    }
    if (args.isCurrent?.() === false) return { status: 403 };
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { status: 400 };
    }
    const value =
      typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as { value?: unknown }).value
        : undefined;
    if (typeof value !== 'string' || value.trim().length === 0) return { status: 400 };
    if (value.length > GHOST_SECRET_VALUE_MAX_CHARS) return { status: 413 };
    if (value.trim() === GHOST_SAVED_CREDENTIAL_MARKER) return { status: 400 };
    try {
      assertGhostProtocolTargetCurrent(args.isCurrent);
      if (!vault.store(instanceKey, secretKey, value.trim())) return { status: 500 };
      vault.remove(instanceKey, ghostSavedCredentialReferenceKey(secretKey));
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError) return { status: 403 };
      log?.warn('ghost secret 入库意外失败', { instanceKey, secretKey, err: String(err) });
      return { status: 500 };
    }
    try {
      args.onStored?.(secretKey);
    } catch (err) {
      log?.warn('ghost secret onStored 通知失败(不影响入库结果)', { instanceKey,
        secretKey,
        err: String(err),
      });
    }
    return { status: 204 };
  }

  if (method === 'DELETE') {
    try {
      assertGhostProtocolTargetCurrent(args.isCurrent);
      vault.remove(instanceKey, secretKey);
      vault.remove(instanceKey, ghostSavedCredentialReferenceKey(secretKey));
      return { status: 204 };
    } catch (err) {
      if (err instanceof GhostProtocolTargetChangedError) return { status: 403 };
      log?.warn('ghost secret 清除意外失败', { instanceKey, secretKey, err: String(err) });
      return { status: 500 };
    }
  }

  return { status: 405 };
}
