import { ghostInstallApprovalToken, type InstalledGhost } from '../../shared/ghost.js';
import { isGhostInstanceId } from '../../shared/pluginIdentity.js';
import { isReusableSavedSecret } from '../../shared/pluginAccountReuse.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import type { GhostSavedCredentialManager } from './ghostSavedCredentials.js';
import type { GhostOauthAccountManager } from './ghostOauthAccounts.js';

export function createGhostReuseAccount(ports: {
  find(id: string): InstalledGhost | null;
  requireAvailable(id: string): void;
  saved: Pick<GhostSavedCredentialManager, 'reuse' | 'disconnect'>;
  oauth: Pick<GhostOauthAccountManager, 'reuseAccount' | 'listAccounts' | 'disconnectAccount'>;
  withLock<T>(id: string, run: () => T): Promise<T>;
  notify(id: string, change: { source: 'secret' | 'oauth'; ref: string }): void;
}) {
  return async (id: unknown, payload: unknown, assertCurrent: () => void) => {
    assertCurrent();
    if (typeof id !== 'string' || !isGhostInstanceId(id) || !payload || typeof payload !== 'object' || Array.isArray(payload)) throwIpcError('INVALID_PARAMS', 'Invalid account reuse request');
    ports.requireAvailable(id);
    const request = payload as Record<string, unknown>;
    const ghost = ports.find(id);
    const secret = ghost?.manifest.network?.secrets?.find(item => item.key === request.secretKey);
    if (!ghost || !secret) throwIpcError('NOT_FOUND', 'Credential declaration not found');
    const revision = ghostInstallApprovalToken(ghost.approval);
    const assertInstallation = () => {
      assertCurrent();
      ports.requireAvailable(id);
      const current = ports.find(id);
      if (!current || current.dir !== ghost.dir || current.namespace !== ghost.namespace ||
          current.enabled !== ghost.enabled || ghostInstallApprovalToken(current.approval) !== revision)
        throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
    };
    if (isReusableSavedSecret(secret)) {
      const manager = ports.saved;
      if (request.kind === 'disconnect' && typeof request.accountId === 'string') {
        return ports.withLock(id, () => {
          assertInstallation();
          const result = manager.disconnect(id, secret.key, request.accountId as string);
          if (result.ok) ports.notify(id, { source: 'secret', ref: secret.key });
          return result;
        });
      }
      const source = request.source as Record<string, unknown> | null;
      if (request.kind !== 'connect' || !source || typeof source !== 'object' || Array.isArray(source) ||
          (source.kind !== 'secret' && source.kind !== 'connection') ||
          !['instanceKey', 'secretKey', 'accountId'].every(key => typeof source[key] === 'string' && source[key].length > 0 && source[key].length <= 512)) throwIpcError('INVALID_PARAMS', 'Invalid saved credential reference');
      if (!ghost.enabled || ghost.approval?.state !== 'approved') throwIpcError('PERMISSION_DENIED', 'Plugin is not enabled and approved');
      const result = await manager.reuse(id, secret.key, { kind: source.kind,
        instanceKey: source.instanceKey as string, secretKey: source.secretKey as string, accountId: source.accountId as string }, assertInstallation);
      assertInstallation();
      if (result.ok) ports.notify(id, { source: 'secret', ref: secret.key });
      return result;
    }
    if (secret.source !== 'oauth' || !secret.oauth) throwIpcError('NOT_FOUND', 'OAuth declaration not found');
    const manager = ports.oauth;
    if (request.kind === 'disconnect' && typeof request.accountId === 'string') {
      return ports.withLock(id, () => {
        assertInstallation();
        const currentSecret = ports.find(id)?.manifest.network?.secrets?.find(item => item.source === 'oauth' && item.key === secret.key);
        if (!currentSecret?.oauth || !manager.listAccounts(id, secret.key, currentSecret.oauth).some(account => account.id === request.accountId && account.reused)) throwIpcError('NOT_FOUND', 'Reused account not found');
        if (!manager.disconnectAccount(id, secret.key, request.accountId as string)) return { ok: false, error: 'VAULT_WRITE_FAILED' };
        ports.notify(id, { source: 'oauth', ref: secret.key });
        return { ok: true };
      });
    }
    const source = request.source as Record<string, unknown> | null;
    if (request.kind !== 'connect' || !source || typeof source !== 'object' || Array.isArray(source) ||
        !['instanceKey', 'secretKey', 'accountId'].every(key => typeof source[key] === 'string' && source[key].length > 0 && source[key].length <= 512)) throwIpcError('INVALID_PARAMS', 'Invalid account reference');
    if (!ghost.enabled || ghost.approval?.state !== 'approved') throwIpcError('PERMISSION_DENIED', 'Plugin is not enabled and approved');
    const result = await manager.reuseAccount(id, secret.key, secret.oauth, {
      instanceKey: source.instanceKey as string, secretKey: source.secretKey as string, accountId: source.accountId as string,
    }, assertInstallation);
    assertInstallation();
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  };
}
