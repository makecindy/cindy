import type { IMErrorCode, IMStatus } from '@cindy/im';

import type { OfficialTelegramStatus } from '../../shared/hookControlIpc.js';
import { pickOfficialTelegramStatus } from '../hook-control/officialTelegramStatus.js';

import { createLogger } from '../logger.js';
import { throwIpcError } from '../utils/ipcValidate.js';

const log = createLogger('device-link:telegram');

export interface TelegramRemoteSource {
  getStatus(): IMStatus;
  goOffline(expectedAppId?: string, assertAllowed?: () => void): Promise<void>;
  goOnline(): Promise<boolean>;
}

let source: TelegramRemoteSource | null = null;
let readOfficialStatus: (() => OfficialTelegramStatus | undefined) | null = null;

export function setOfficialTelegramRemoteStatus(next: () => OfficialTelegramStatus | undefined): void {
  readOfficialStatus = next;
}
export function readOfficialTelegramRemoteStatus(): OfficialTelegramStatus | undefined {
  return readOfficialStatus?.();
}

export function setTelegramRemoteSource(next: TelegramRemoteSource | null): void {
  source = next;
}

export interface TelegramRemoteStatus {
  kind: 'idle' | 'connecting' | 'connected' | 'conflict' | 'offline' | 'error';
  appId: string | null;
  reason: string | null;
  code: IMErrorCode | null;
  official?: OfficialTelegramStatus;
}

const NOT_CONFIGURED: TelegramRemoteStatus = { kind: 'idle', appId: null, reason: null, code: null };

function projectStatus(activeSource: TelegramRemoteSource | null): TelegramRemoteStatus {
  if (!activeSource) return { ...NOT_CONFIGURED };
  const status = activeSource.getStatus();
  return {
    kind: status.kind,
    appId: 'appId' in status && /^\d{1,20}$/.test(status.appId) ? status.appId : null,
    reason: status.kind === 'error' ? status.reason : null,
    code: status.kind === 'error' ? (status.code ?? null) : null,
  };
}

async function requestOffline(
  readSource: () => TelegramRemoteSource | null,
  arg: unknown,
  assertAllowed?: () => void,
): Promise<TelegramRemoteStatus> {
  if (!arg || typeof arg !== 'object' || Array.isArray(arg)) {
    throwIpcError(
      'INVALID_PARAMS',
      'expected an object payload { online: boolean, expectedAppId: string }',
    );
  }
  const record = arg as Record<string, unknown>;
  const online = record.online;
  if (typeof online !== 'boolean') {
    throwIpcError('INVALID_PARAMS', '"online" must be a boolean');
  }
  const expectedAppId = record.expectedAppId;
  if (typeof expectedAppId !== 'string' || !expectedAppId) {
    throwIpcError('INVALID_PARAMS', '"expectedAppId" must be a non-empty string');
  }
  if (online) {
    log.warn('remote set-online(true) rejected: bringing a device online is local-only');
    throwIpcError('PERMISSION_DENIED', 'bringing a device online remotely is not allowed');
  }

  const activeSource = readSource();
  const current = projectStatus(activeSource);
  if (!activeSource || current.appId !== expectedAppId) {
    throwIpcError('PRECONDITION_FAILED', 'Telegram bot changed since the status probe');
  }
  assertAllowed?.();
  await activeSource.goOffline(expectedAppId, assertAllowed);
  assertAllowed?.();
  const projected = projectStatus(readSource());
  log.info(`remote set-online(false) -> ${projected.kind}`);
  return projected;
}

export function createTelegramRemoteControl(
  readSource: () => TelegramRemoteSource | null,
  getOfficial?: () => OfficialTelegramStatus | undefined,
) {
  function withOfficial(personal: TelegramRemoteStatus): TelegramRemoteStatus {
    const official = getOfficial?.();
    return official ? { ...personal, official: pickOfficialTelegramStatus(official) } : personal;
  }
  return {
    readTelegramRemoteStatus: () => withOfficial(projectStatus(readSource())),
    async setTelegramRemoteOnline(arg: unknown, assertAllowed?: () => void) {
      return withOfficial(await requestOffline(readSource, arg, assertAllowed));
    },
  };
}

const desktop = createTelegramRemoteControl(() => source, () => readOfficialStatus?.());
export const readTelegramRemoteStatus = desktop.readTelegramRemoteStatus;
export const setTelegramRemoteOnline = (arg: unknown) => desktop.setTelegramRemoteOnline(arg);
