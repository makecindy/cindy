import type {
  BotImConnectionAddInput,
  BotImFeishuRegistrationBeginResult,
  BotImFeishuRegistrationStatus,
} from '../../../shared/botImConnection';
import { throwIpcError } from '../../utils/ipcValidate';
import {
  cancelFeishuConnectionRegistration,
  startFeishuConnectionRegistration,
  type FeishuConnectionRegistrationOptions,
} from './botImFeishuRegistration';

export interface FeishuRegistrationDeps {
  readBotStatus(botId: string): Promise<string | null>;
  activeOwnerKey(): string;
  isOwnerBoundaryPending(): boolean;
  request: FeishuConnectionRegistrationOptions['request'];
  poll: FeishuConnectionRegistrationOptions['poll'];
  addConnection(
    input: Extract<BotImConnectionAddInput, { channel: 'feishu' }>,
    options: { ownerUserId?: string; shouldProceed: () => boolean },
  ): Promise<{ connection: { id: string } }>;
  removeConnection(id: string): Promise<unknown>;
  onStatus(status: BotImFeishuRegistrationStatus): void;
  log: { warn(message: string): void };
}

export async function beginFeishuRegistration(
  deps: FeishuRegistrationDeps,
  payload: unknown,
): Promise<BotImFeishuRegistrationBeginResult> {
  const p = payload as { botId?: unknown; service?: unknown } | null;
  const botId = typeof p?.botId === 'string' ? p.botId.trim() : '';
  if (!botId) throwIpcError('INVALID_PARAMS', 'botId is required');
  if (p?.service !== 'feishu' && p?.service !== 'lark') {
    throwIpcError('INVALID_PARAMS', 'service is required');
  }
  const service = p.service;

  const status = await deps.readBotStatus(botId);
  if (status === null) throwIpcError('NOT_FOUND', 'BOT_NOT_FOUND');
  if (status !== 'active') throwIpcError('PRECONDITION_FAILED', 'BOT_INACTIVE: ' + status);

  const ownerKey = deps.activeOwnerKey();
  const stillOwner = () => !deps.isOwnerBoundaryPending() && deps.activeOwnerKey() === ownerKey;

  const result = await startFeishuConnectionRegistration({
    service,
    request: deps.request,
    poll: deps.poll,
    isCurrent: stillOwner,
    onStatus: deps.onStatus,
    commit: async (success, isCurrent) => {
      const { connection } = await deps.addConnection(
        {
          botId,
          channel: 'feishu',
          appId: success.clientId,
          appSecret: success.clientSecret,
          service: success.tenantBrand ?? service,
        },
        {
          ...(success.ownerOpenId ? { ownerUserId: success.ownerOpenId } : {}),
          shouldProceed: isCurrent,
        },
      );
      if (isCurrent()) return;
      await deps.removeConnection(connection.id).catch((error: unknown) => {
        deps.log.warn('rollback cancelled bot connection failed: ' + String(error));
      });
      throw new Error('CANCELLED');
    },
  });
  if (!result.ok) {
    if (result.error === 'CANCELLED') {
      throwIpcError('PRECONDITION_FAILED', 'CANCELLED');
    }
    throwIpcError('INTERNAL', result.error ?? 'FEISHU_REGISTRATION_BEGIN_FAILED');
  }
  return result;
}

export function cancelFeishuRegistration(payload: unknown): { ok: true } {
  const runId = (payload as { runId?: unknown } | null)?.runId;
  cancelFeishuConnectionRegistration(typeof runId === 'number' ? runId : undefined);
  return { ok: true };
}
