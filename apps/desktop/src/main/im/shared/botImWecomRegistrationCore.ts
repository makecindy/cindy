import type { BotImConnectionAddInput, BotImWecomRegistrationBeginResult, BotImWecomRegistrationStatus } from '../../../shared/botImConnection';
import { throwIpcError } from '../../utils/ipcValidate';
import {
  cancelWecomConnectionRegistration,
  startWecomConnectionRegistration,
  type WecomConnectionRegistrationOptions,
} from './botImWecomRegistration';

export interface WecomRegistrationPorts {
  isCommittedOwner?(): boolean;
  readBotStatus(botId: string): Promise<string | null>;
  ownerKey(): string | null;
  isOwnerBoundaryPending(): boolean;
  assertWritable(): void;
  request: WecomConnectionRegistrationOptions['request'];
  poll: WecomConnectionRegistrationOptions['poll'];
  addConnection(
    input: Extract<BotImConnectionAddInput, { channel: 'wecom' }>,
    options: { shouldProceed: () => boolean },
  ): Promise<{ connection: { id: string } }>;
  removeConnection(id: string): Promise<unknown>;
  onStatus(ownerKey: string, status: BotImWecomRegistrationStatus): void;
  log: { warn(message: string): void };
}

export function createWecomRegistration(ports: WecomRegistrationPorts) {
  let current: { owner: string; runId?: number } | null = null;

  async function begin(payload: unknown): Promise<BotImWecomRegistrationBeginResult> {
    const p = payload as { botId?: unknown } | null;
    const botId = typeof p?.botId === 'string' ? p.botId.trim() : '';
    if (!botId) throwIpcError('INVALID_PARAMS', 'botId is required');
    const owner = ports.ownerKey();
    if (!owner || ports.isOwnerBoundaryPending()) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
    ports.assertWritable();
    const { addConnection, removeConnection, isCommittedOwner, readBotStatus } = ports;
    let committed = false;
    const stillOwner = () => {
      try {
        if (committed && isCommittedOwner) return isCommittedOwner();
        if (ports.isOwnerBoundaryPending() || ports.ownerKey() !== owner) return false;
        ports.assertWritable();
        return true;
      } catch {
        return false;
      }
    };
    const run: { owner: string; runId?: number } = { owner };
    current = run;
    const result = await startWecomConnectionRegistration({
      async validate() {
        const status = await readBotStatus(botId);
        ports.assertWritable();
        if (!stillOwner()) throwIpcError('PRECONDITION_FAILED', 'OWNER_SCOPE_CHANGED');
        if (status === null) throwIpcError('NOT_FOUND', 'BOT_NOT_FOUND');
        if (status !== 'active') throwIpcError('PRECONDITION_FAILED', 'BOT_INACTIVE: ' + status);
      },
      request: ports.request,
      poll: ports.poll,
      isCurrent: stillOwner,
      onStatus: status => ports.onStatus(owner, status),
      commit: async (success, isCurrent) => {
        if (!isCurrent()) throw new Error('CANCELLED');
        const { connection } = await addConnection(
          { botId, channel: 'wecom', wecomBotId: success.botId, secret: success.secret },
          { shouldProceed: isCurrent },
        );
        committed = true;
        if (isCurrent()) return;
        if (!stillOwner()) throw new Error('CANCELLED');
        await removeConnection(connection.id).catch((error: unknown) => {
          ports.log.warn('rollback cancelled wecom bot connection failed: ' + String(error));
        });
        throw new Error('CANCELLED');
      },
    }, id => { run.runId = id; });
    if (!result.ok) {
      if (current === run) current = null;
      if (result.error === 'CANCELLED') throwIpcError('PRECONDITION_FAILED', 'CANCELLED');
      throwIpcError('INTERNAL', result.error ?? 'WECOM_REGISTRATION_BEGIN_FAILED');
    }
    return result;
  }

  function cancel(payload: unknown): { ok: true } {
    const runId = (payload as { runId?: unknown } | null)?.runId;
    const run = current;
    if (!run || run.owner !== ports.ownerKey()) return { ok: true };
    if (typeof runId === 'number' && run.runId !== runId) return { ok: true };
    current = null;
    if (run.runId !== undefined) cancelWecomConnectionRegistration(run.runId);
    return { ok: true };
  }

  return { begin, cancel };
}
