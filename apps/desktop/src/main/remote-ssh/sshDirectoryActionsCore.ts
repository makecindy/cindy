import { z } from 'zod';
import { SSH_ACCESS_MAX_KEY_TEXT_CHARS } from '@cindy/device-link';
import type { IpcErrorCode } from '../../shared/ipc-errors.js';
import { SshAccessKeyLimitError, SshAccessTargetError, type SshAccessTarget } from '../ssh-access/sshAccessTargetCore.js';
import { SSH_ACCESS_MAX_LABEL_CHARS } from '../ssh-access/sshAccessRecord.js';
import type { SshDeviceHostView, SshAccessLocalRequest, SshDeviceHostsRequest } from '../../shared/sshAccess.js';
import type { SshAccessController } from '../ssh-access/sshAccessController.js';
import { expandHome, type AddHostInput, type HostConfig, type RemoteHost } from '@cindy/maker-remote-ssh';
import { throwIpcError, requireObject, requireString } from '../utils/ipcValidate.js';
import type { SshHostAgentProxyPref } from '../../shared/agentProxyConfig.js';
import { normalizeAgentProxyInput } from './sshHostPrefsCore.js';
import { remoteConnectionFieldsChanged } from './remoteSshReloadCore.js';
import { withSshDirectoryWriterLock } from './sshDirectoryWriterLockCore.js';

export function captureSshConfigAdmission(current: () => void, host: () => RemoteHost | undefined) {
  current();
  const original = host();
  const config: HostConfig | undefined = original && { ...original.config };
  return () => {
    current();
    const actual = host();
    if (actual !== original || (config && (!actual || config.managedByCindy !== actual.config.managedByCindy ||
        remoteConnectionFieldsChanged(config, actual.config)))) {
      throwIpcError('PRECONDITION_FAILED', 'The SSH host changed while the operation was queued');
    }
  };
}

export function normalizeAddInput(
  raw: unknown,
  options: { allowIdentityFileUnchanged?: boolean } = {},
): AddHostInput & {
  displayName: string;
  identityFileUnchanged: boolean;
  agentProxy?: SshHostAgentProxyPref | null;
} {
  const obj = requireObject(raw, 'host');
  const id = requireString(obj.id, 'id').trim();
  if (!id
    || /[\s\0]/.test(id)
    || id.includes('*')
    || id.includes('?')
    || id.includes('[')
    || id.startsWith('!')) {
    throwIpcError('INVALID_PARAMS', 'id must not contain whitespace or SSH pattern characters');
  }
  const hostname = requireString(obj.hostname, 'hostname').trim();
  if (!hostname || /[\s\0]/.test(hostname)) {
    throwIpcError('INVALID_PARAMS', 'hostname must be a non-empty SSH host without whitespace');
  }
  const displayName = typeof obj.displayName === 'string' && obj.displayName.trim()
    ? obj.displayName.trim()
    : id;
  const user = requireString(obj.user, 'user').trim();
  if (!user || /[\s\0]/.test(user)) {
    throwIpcError('INVALID_PARAMS', 'user must be a non-empty SSH user without whitespace');
  }
  const port = typeof obj.port === 'number' && Number.isInteger(obj.port) && obj.port > 0 && obj.port < 65536
    ? obj.port
    : 22;
  const authMethod = obj.authMethod === 'openssh' ? 'openssh' as const
    : obj.authMethod === 'key' ? 'key' as const : 'agent' as const;
  const identityFile = typeof obj.identityFile === 'string' && obj.identityFile.trim()
    ? expandHome(obj.identityFile.trim())
    : undefined;
  const identityFileUnchanged = obj.identityFileUnchanged === true;
  if (identityFileUnchanged && !options.allowIdentityFileUnchanged) {
    throwIpcError('INVALID_PARAMS', 'identityFileUnchanged is only valid when updating a host');
  }
  if (identityFileUnchanged && identityFile !== undefined) {
    throwIpcError('INVALID_PARAMS', 'identityFile and identityFileUnchanged are mutually exclusive');
  }
  if (identityFile && /[\0\r\n]/.test(identityFile)) {
    throwIpcError('INVALID_PARAMS', 'identityFile must not contain NUL or line breaks');
  }
  if (authMethod === 'key' && !identityFile && !identityFileUnchanged) {
    throwIpcError('INVALID_PARAMS', 'identityFile required when authMethod is "key"');
  }
  const agentProxy = normalizeAgentProxyInput(obj.agentProxy);
  return {
    id,
    displayName,
    hostname,
    port,
    user,
    authMethod,
    identityFile,
    identityFileUnchanged,
    ...(agentProxy !== undefined ? { agentProxy } : {}),
  };
}

const requestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('read') }),
  z.strictObject({ operation: z.literal('set-enabled'), enabled: z.boolean().nullable() }),
  z.strictObject({
    operation: z.literal('add-key'),
    publicKey: z.string().min(1).max(SSH_ACCESS_MAX_KEY_TEXT_CHARS),
    label: z.string().max(SSH_ACCESS_MAX_LABEL_CHARS * 4).optional(),
  }),
  z.strictObject({ operation: z.literal('remove-key'), fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/) }),
  z.strictObject({ operation: z.literal('remove-device'), deviceId: z.string().min(1).max(128) }),
  z.strictObject({ operation: z.literal('end-sessions') }),
]);

const IPC_CODES: Record<SshAccessTargetError['code'], IpcErrorCode> = {
  SSH_ACCESS_INVALID: 'INVALID_PARAMS',
  SSH_ACCESS_KEY_IN_USE: 'ALREADY_EXISTS',
  SSH_ACCESS_DISABLED: 'PRECONDITION_FAILED',
  SSH_ACCESS_UNAVAILABLE: 'PRECONDITION_FAILED',
  SSH_ACCESS_WRITE_FAILED: 'INTERNAL',
};

export async function handleSshAccessRequest(target: SshAccessTarget | null, raw: unknown, check?: () => void, scopeCheck?: () => void): Promise<unknown> {
  check?.();
  const parsed = requestSchema.safeParse(raw);
  if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid SSH access request');
  if (!target) throwIpcError('PRECONDITION_FAILED', 'SSH access is not available yet');
  const request: SshAccessLocalRequest = parsed.data;
  try {
    const perform = async () => {
      switch (request.operation) {
        case 'read': return await target.readLocal(check);
        case 'set-enabled': return await target.setEnabled(request.enabled, check, scopeCheck);
        case 'add-key': return await target.addManualKey(request.publicKey, request.label, check, scopeCheck);
        case 'remove-key': return await target.removeManualKey(request.fingerprint, check, scopeCheck);
        case 'remove-device': return await target.removeDevice(request.deviceId, check, scopeCheck);
        case 'end-sessions': return await target.endAllSessions(check);
      }
    };
    const result = await perform();
    check?.();
    return result;
  } catch (error) {
    check?.();
    if (error instanceof SshAccessKeyLimitError) throwIpcError('SSH_ACCESS_KEY_LIMIT', error.message);
    if (error instanceof SshAccessTargetError) throwIpcError(IPC_CODES[error.code], error.message);
    throwIpcError('INTERNAL', 'SSH access request failed');
  }
}

const deviceHostsRequestSchema = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('read') }),
  z.strictObject({ operation: z.literal('restore'), deviceId: z.string().min(1).max(128) }),
]);

export function handleLockedSshDeviceHostsRequest(
  controller: Pick<SshAccessController, 'readState' | 'restoreHost'> | null,
  raw: unknown,
  check?: () => void,
  lock?: Parameters<typeof withSshDirectoryWriterLock>[1],
): Promise<SshDeviceHostView[]> {
  return withSshDirectoryWriterLock(() => handleSshDeviceHostsRequest(controller, raw, check), lock);
}

export async function handleSshDeviceHostsRequest(
  controller: Pick<SshAccessController, 'readState' | 'restoreHost'> | null,
  raw: unknown,
  check?: () => void,
  scopeCheck?: () => void,
): Promise<SshDeviceHostView[]> {
  check?.();
  const parsed = deviceHostsRequestSchema.safeParse(raw);
  if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid SSH device hosts request');
  if (!controller) return [];
  const request: SshDeviceHostsRequest = parsed.data;
  try {
    const result = request.operation === 'read'
      ? await controller.readState()
      : await controller.restoreHost(request.deviceId, check, scopeCheck);
    check?.();
    return result;
  } catch {
    check?.();
    throwIpcError('INTERNAL', 'SSH device hosts request failed');
  }
}
