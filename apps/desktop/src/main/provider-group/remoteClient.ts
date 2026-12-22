import { MAX_FRAME_BYTES, MAX_TRANSPORT_MESSAGE_BYTES, PROVIDER_GROUP_REMOTE_CHANNEL } from '@cindy/device-link';

import {
  parseProviderGroupRemotePick,
  parseProviderGroupRemoteView,
  providerGroupUsageRowsForWire,
  PROVIDER_GROUP_REMOTE_MAX_USAGE_ROWS,
  PROVIDER_GROUP_REMOTE_MAX_USAGE_REPORT_ROWS,
  type ProviderGroupRemoteCoolCause,
  type ProviderGroupRemoteLease,
  type ProviderGroupRemotePick,
  type ProviderGroupRemoteUsageRow,
  type ProviderGroupDisplayRead,
  type ProviderGroupView,
} from '../../shared/providerGroup.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { PROVIDER_GROUP_FAILURE_COOLDOWN_MS } from './cooling.js';

export const PROVIDER_GROUP_USAGE_REQUEST_MAX_BYTES = Math.min(MAX_FRAME_BYTES, MAX_TRANSPORT_MESSAGE_BYTES) - 64 * 1024;

export type ProviderGroupRemoteInvoke = (
  deviceId: string,
  channel: string,
  args: unknown[],
  options?: { preSend?: () => void },
) => Promise<{ ok: boolean; result?: unknown; error?: { code?: string; message?: string } }>;

export interface ProviderGroupRemoteClient {
  boundReserve(ownerDeviceId: string, providerId: string, sessionId: string, model: string, reservePercent: number): Promise<boolean | undefined>;
  pick(ownerDeviceId: string, input: {
    sessionId: string;
    providerId: string;
    agentKind: 'claude-code' | 'codex' | 'pi';
    model: string;
    exclude: readonly string[];
    quotaRebalance?: string;
    reservePercent?: number;
    allowOffline?: boolean;
  }): Promise<ProviderGroupRemotePick>;
  cool(ownerDeviceId: string, input: {
    providerId: string;
    memberKey: string;
    cause: ProviderGroupRemoteCoolCause;
    resetAt?: number | null;
    model?: string;
  }): Promise<void>;
  leases(ownerDeviceId: string, seq: number, entries: readonly ProviderGroupRemoteLease[]): Promise<void>;
  view(ownerDeviceId: string, providerId: string, modelOrOptions?: string | { model?: string; agentKind?: 'claude-code' | 'codex' | 'pi'; includeGuestSupport?: boolean; display?: ProviderGroupDisplayRead; reservePercent?: number }): Promise<ProviderGroupView>;
  usage(ownerDeviceId: string, report: { seq: number; sinceDay: string | null; rows: readonly ProviderGroupRemoteUsageRow[] }, beforeSend?: () => void): Promise<void>;
}

export class ProviderGroupRemoteUnsupportedError extends Error {
  constructor() {
    super('[UNSUPPORTED_CAPABILITY] the computer with the provider group does not support it');
    this.name = 'ProviderGroupRemoteUnsupportedError';
  }
}

export function recoverProviderGroupViewShares(
  view: ProviderGroupView,
  recoverShares?: (agentDeviceIds: readonly string[]) => Promise<void>,
): void {
  const usable = new Set(view.members.filter((member) => member.state === 'available' || member.state === 'full').map((member) => member.key));
  const shares = view.config?.members.filter((member) => member.kind === 'share' && usable.has(member.key))
    .flatMap((member) => member.agentDeviceId ? [member.agentDeviceId] : []) ?? [];
  void recoverShares?.(shares).catch(() => undefined);
}

export function createProviderGroupRemoteClient(invoke: ProviderGroupRemoteInvoke, options: {
  captureShareRecovery?(): (agentDeviceIds: readonly string[]) => Promise<void>;
} = {}): ProviderGroupRemoteClient {
  async function call(ownerDeviceId: string, request: Record<string, unknown>, preSend?: () => void): Promise<unknown> {
    const result = preSend
      ? await invoke(ownerDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [request], { preSend })
      : await invoke(ownerDeviceId, PROVIDER_GROUP_REMOTE_CHANNEL, [request]);
    if (result.ok) return result.result;
    if (result.error?.code === 'CHANNEL_NOT_ALLOWED') throw new ProviderGroupRemoteUnsupportedError();
    const message = result.error?.message ?? 'provider group request failed';
    throw Object.assign(new Error(/^\[[A-Z_]+\]/.test(message) ? message : `[REMOTE_AGENT_UNAVAILABLE] ${message}`), {
      code: result.error?.code,
    });
  }

  return {
    async boundReserve(ownerDeviceId, providerId, sessionId, model, reservePercent) {
      const result = await call(ownerDeviceId, { action: 'bound-reserve', providerId, sessionId, model, reservePercent });
      if (result && typeof result === 'object' && 'belowReserve' in result && typeof result.belowReserve === 'boolean') {
        return result.belowReserve;
      }
      return undefined;
    },
    async pick(ownerDeviceId, input) {
      const recoverShares = options.captureShareRecovery?.();
      try {
        const raw = await call(ownerDeviceId, {
          action: 'pick',
          sessionId: input.sessionId,
          providerId: input.providerId,
          agentKind: input.agentKind,
          model: input.model,
          exclude: [...input.exclude],
          ...(input.quotaRebalance ? { quotaRebalance: input.quotaRebalance } : {}),
          ...(input.reservePercent ? { reservePercent: input.reservePercent } : {}),
        });
        if (input.quotaRebalance && (!raw || typeof raw !== 'object'
          || (raw as { quotaRebalance?: unknown }).quotaRebalance !== true)) return { kind: 'none' };
        if (input.reservePercent && (!raw || typeof raw !== 'object'
          || (raw as { reserveApplied?: unknown }).reserveApplied !== true)) return { kind: 'unavailable' };
        const pick = parseProviderGroupRemotePick(raw, input.providerId);
        if (pick.kind === 'member' && pick.member.kind === 'share' && pick.member.agentDeviceId) {
          await recoverShares?.([pick.member.agentDeviceId]);
        }
        return pick;
      } catch (error) {
        if (error instanceof ProviderGroupRemoteUnsupportedError) {
          return input.reservePercent ? { kind: 'unavailable' } : { kind: 'none' };
        }
        throw error;
      }
    },

    async cool(ownerDeviceId, input) {
      const scoped = input.cause === 'usage-limit' && !!input.model;
      const request = {
        action: scoped ? 'cool-model' : 'cool',
        providerId: input.providerId,
        memberKey: input.memberKey,
        cause: input.cause,
        ...(input.model ? { model: input.model } : {}),
        ...(typeof input.resetAt === 'number' ? { resetAt: input.resetAt } : {}),
      };
      try {
        await call(ownerDeviceId, request);
      } catch (error) {
        if (!scoped || !(error instanceof Error) || !/unknown provider group action/.test(error.message)) throw error;
        await call(ownerDeviceId, { ...request, action: 'cool', model: undefined,
          resetAt: Date.now() + PROVIDER_GROUP_FAILURE_COOLDOWN_MS });
      }
    },

    async leases(ownerDeviceId, seq, entries) {
      await call(ownerDeviceId, { action: 'leases', seq, entries: entries.map((e) => ({ ...e })) });
    },

    async view(ownerDeviceId, providerId, modelOrOptions) {
      const recoverShares = options.captureShareRecovery?.();
      const model = typeof modelOrOptions === 'string' ? modelOrOptions : modelOrOptions?.model;
      const agentKind = typeof modelOrOptions === 'object' ? modelOrOptions?.agentKind : undefined;
      const includeGuestSupport = typeof modelOrOptions === 'object' && modelOrOptions?.includeGuestSupport === true;
      const view = parseProviderGroupRemoteView(await call(ownerDeviceId, {
        action: 'view',
        providerId,
        ...(model ? { model } : {}),
        ...(agentKind ? { agentKind } : {}),
        ...(typeof modelOrOptions === 'object' && modelOrOptions.reservePercent ? { reservePercent: modelOrOptions.reservePercent } : {}),
        ...(typeof modelOrOptions === 'object' && modelOrOptions.display ? { display: modelOrOptions.display } : {}),
        ...(includeGuestSupport ? { includeGuestSupport: true } : {}),
      }), providerId);
      recoverProviderGroupViewShares(view, recoverShares);
      return view;
    },

    async usage(ownerDeviceId, report, beforeSend) {
      try {
        if (report.rows.length > PROVIDER_GROUP_REMOTE_MAX_USAGE_REPORT_ROWS) {
          throwIpcError('INVALID_PARAMS', 'provider group usage report exceeds ledger limit');
        }
        const rows = providerGroupUsageRowsForWire(report.rows);
        const rowBytes = rows.map((row) => Buffer.byteLength(JSON.stringify(row), 'utf8'));
        const request = { action: 'usage', seq: report.seq, sinceDay: report.sinceDay, rows: [] as unknown[][] };
        const singleBytes = Buffer.byteLength(JSON.stringify(request), 'utf8')
          + rowBytes.reduce((total, bytes) => total + bytes, 0) + Math.max(0, rows.length - 1);
        if (rows.length <= PROVIDER_GROUP_REMOTE_MAX_USAGE_ROWS && singleBytes <= PROVIDER_GROUP_USAGE_REQUEST_MAX_BYTES) {
          beforeSend?.();
          await call(ownerDeviceId, { ...request, rows }, beforeSend);
          return;
        }
        for (let offset = 0; offset < rows.length;) {
          const request = {
            action: 'usage-part', seq: report.seq, sinceDay: report.sinceDay, offset, total: rows.length, rows: [] as unknown[][],
          };
          let bytes = Buffer.byteLength(JSON.stringify(request), 'utf8');
          let end = offset;
          while (end < rows.length && end - offset < PROVIDER_GROUP_REMOTE_MAX_USAGE_ROWS) {
            const added = rowBytes[end]! + (end > offset ? 1 : 0);
            if (bytes + added > PROVIDER_GROUP_USAGE_REQUEST_MAX_BYTES) break;
            bytes += added;
            end++;
          }
          if (end === offset) throwIpcError('INVALID_PARAMS', 'provider group usage row exceeds transport budget');
          beforeSend?.();
          const raw = await call(ownerDeviceId, { ...request, rows: rows.slice(offset, end) }, beforeSend);
          const ack = raw as { seq?: unknown; received?: unknown; committed?: unknown } | null;
          if (!ack || ack.seq !== report.seq || ack.received !== end
            || typeof ack.committed !== 'boolean' || (!ack.committed && end === rows.length)) {
            throwIpcError('PRECONDITION_FAILED', 'provider group usage report part was not acknowledged');
          }
          if (ack.committed) return;
          offset = end;
        }
      } catch (error) {
        if (error instanceof Error && /unknown provider group action/.test(error.message)) {
          throw new ProviderGroupRemoteUnsupportedError();
        }
        throw error;
      }
    },
  };
}
