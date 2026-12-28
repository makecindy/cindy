import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';
import type { ModelPriceQuote } from '../../../shared/regionalMoney.js';

const mocks = vi.hoisted(() => ({ scopeCurrent: true, warn: vi.fn() }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: mocks.warn }) }));
vi.mock('../../device-link/broadcast-tap.js', () => ({
  captureDataOwnerBroadcastScope: () => ({ ownerStamp: 'owner-1' }),
  isDataOwnerBroadcastScopeCurrent: () => mocks.scopeCurrent,
}));

import {
  byokMediaValue,
  captureByokMediaValueTurnWith,
  mediaUsageTokens,
  recordByokMediaValueWith,
  type ByokMediaValuePorts,
} from '../byokMediaValueCore.js';
import { extractEstimatedSessionValueEntries } from '../../localDb/ipc/messages.js';

const quote = (patch: Partial<ModelPriceQuote> = {}): ModelPriceQuote => ({
  providerId: 'byok-acme', modelId: 'byok-acme/clip', currency: 'CNY', source: 'provider-reference', approximate: true,
  inputPerMtok: 10, outputPerMtok: 10, ...patch,
});

describe('mediaUsageTokens', () => {
  it('reads a non-negative integer (or digit string) at an exact path', () => {
    expect(mediaUsageTokens({ tokenhub_usage: { total_tokens: 13000 } }, ['tokenhub_usage', 'total_tokens'])).toBe(13000);
    expect(mediaUsageTokens({ task: { usage: { total_tokens: '120000' } } }, ['task', 'usage', 'total_tokens'])).toBe(120000);
    expect(mediaUsageTokens({ usage: { total_tokens: 0 } }, ['usage', 'total_tokens'])).toBe(0);
  });

  it('treats missing, fractional, negative, oversized or inherited values as unknown', () => {
    for (const response of [{}, { usage: null }, { usage: { total_tokens: 1.5 } }, { usage: { total_tokens: -3 } },
      { usage: { total_tokens: Number.MAX_SAFE_INTEGER + 2 } }, { usage: { total_tokens: '12a' } }, { usage: [] }]) {
      expect(mediaUsageTokens(response, ['usage', 'total_tokens'])).toBeNull();
    }
    expect(mediaUsageTokens({ usage: Object.create({ total_tokens: 5 }) }, ['usage', 'total_tokens'])).toBeNull();
    expect(mediaUsageTokens({ usage: { total_tokens: 5 } }, undefined)).toBeNull();
  });
});

describe('byokMediaValue', () => {
  it('prices tokens with the directory unit price and the enterprise discount, as a reference estimate', () => {
    expect(byokMediaValue(475_200, quote())).toEqual({ amount: expect.closeTo(4.752, 9), currency: 'CNY', approximate: true,
      kind: 'value-estimate', estimateReasons: ['reference-price'] });
    expect(byokMediaValue(1_000_000, quote({ costDiscount: 0.2 }))?.amount).toBeCloseTo(8, 9);
  });

  it('adds nothing without a usable price or tokens', () => {
    expect(byokMediaValue(1000, undefined)).toBeNull();
    expect(byokMediaValue(1000, quote({ inputPerMtok: 0 }))).toBeNull();
    expect(byokMediaValue(0, quote())).toBeNull();
    expect(byokMediaValue(1000, quote({ costDiscount: 1 }))).toBeNull();
  });
});

describe('recordByokMediaValueWith', () => {
  let meta: Record<string, unknown>;
  let db: DbClient;
  let ports: ByokMediaValuePorts & { broadcastTurnCostPayload: ReturnType<typeof vi.fn> };
  const target = { sessionId: 'session-1', clientId: 'user-1', key: 'invocation-1', modelName: 'Google 生图 v4' };
  beforeEach(() => {
    mocks.scopeCurrent = true;
    meta = { mediaValueEstimates: [{ amount: 1, currency: 'CNY', approximate: true, kind: 'value-estimate' }], other: true };
    db = {
      queryOne: vi.fn(async () => ({ agentMeta: JSON.stringify(meta) })),
      exec: vi.fn(async (_sql: string, params: unknown[]) => { Object.assign(meta, JSON.parse(String(params[0]))); }),
    } as unknown as DbClient;
    ports = {
      enqueueDurableWrite: async (_label, fn) => fn(),
      captureMediaUserTurn: vi.fn(async () => ({ clientId: 'user-1', scheduleId: 'ignored' })),
      broadcastTurnCostPayload: vi.fn(),
      refreshUserTurnCost: vi.fn(async () => null),
      priceQuote: vi.fn(() => quote()),
      providerName: () => '腾讯云 TokenHub',
    };
  });

  it('warns once without exposing refresh errors and still broadcasts recorded media', async () => {
    ports.refreshUserTurnCost = vi.fn().mockRejectedValue(new Error('private detail'));
    await recordByokMediaValueWith(ports, { db, target, providerId: 'byok-acme', modelId: 'm', tokens: 10 });
    expect(mocks.warn).toHaveBeenCalledExactlyOnceWith('Failed to refresh BYOK media user-turn cost');
    expect(ports.broadcastTurnCostPayload).toHaveBeenCalledOnce();
  });

  it('captures the round at submission time through the durable queue', async () => {
    const enqueue = vi.fn(async (_label: string, fn: () => unknown) => fn());
    expect(await captureByokMediaValueTurnWith({ ...ports, enqueueDurableWrite: enqueue as ByokMediaValuePorts['enqueueDurableWrite'] }, db, 'session-1'))
      .toEqual({ clientId: 'user-1' });
    expect(enqueue).toHaveBeenCalledWith('byok-media-value-target', expect.any(Function));
    ports.captureMediaUserTurn = vi.fn(async () => null);
    expect(await captureByokMediaValueTurnWith(ports, db, 'session-1')).toBeNull();
  });

  it('adds the value to the submit-time user message under the model name and pushes the new estimate', async () => {
    await recordByokMediaValueWith(ports, { db, target, providerId: 'byok-acme', modelId: 'byok-acme/clip', tokens: 108_000 });
    expect(ports.priceQuote).toHaveBeenCalledWith('byok-acme', 'byok-acme/clip');
    expect(db.queryOne).toHaveBeenCalledWith(expect.any(String), ['session-1', 'user-1']);
    expect(ports.captureMediaUserTurn).not.toHaveBeenCalled();
    expect(meta.other).toBe(true);
    expect(meta.mediaValueEstimates).toEqual([expect.objectContaining({ amount: expect.closeTo(2.08, 9), currency: 'CNY', kind: 'value-estimate' })]);
    expect(meta.mediaValueDetails).toEqual([{ model: 'Google 生图 v4', category: 'additional', billingSource: 'provider', providerId: 'byok-acme',
      providerName: '腾讯云 TokenHub', money: { amount: expect.closeTo(1.08, 9), currency: 'CNY', approximate: true, kind: 'value-estimate' },
      valueKey: 'invocation-1' }]);
    expect(ports.broadcastTurnCostPayload).toHaveBeenCalledWith(
      { sessionId: 'session-1', clientId: 'user-1', mediaValueEstimates: meta.mediaValueEstimates }, { ownerStamp: 'owner-1' });
    expect(extractEstimatedSessionValueEntries([{ clientId: 'user-1', role: 'user', agentMeta: JSON.stringify(meta) }]))
      .toEqual([{ clientId: 'user-1', money: expect.objectContaining({ amount: expect.closeTo(2.08, 9), kind: 'value-estimate' }) }]);
  });

  it('values one upstream task once, however many invocations complete it', async () => {
    const input = { db, target, providerId: 'byok-acme', modelId: 'byok-acme/clip', tokens: 108_000 };
    await recordByokMediaValueWith(ports, input);
    await recordByokMediaValueWith(ports, input);
    expect(db.exec).toHaveBeenCalledOnce();
    expect(ports.broadcastTurnCostPayload).toHaveBeenCalledOnce();
    await recordByokMediaValueWith(ports, { ...input, target: { ...target, key: 'invocation-2' } });
    expect(db.exec).toHaveBeenCalledTimes(2);
    expect((meta.mediaValueDetails as unknown[]).length).toBe(2);
  });

  it('writes nothing without a price, a target message or a current owner', async () => {
    ports.priceQuote = vi.fn(() => undefined);
    await recordByokMediaValueWith(ports, { db, target, providerId: 'byok-acme', modelId: 'm', tokens: 10 });
    expect(db.queryOne).not.toHaveBeenCalled();
    ports.priceQuote = vi.fn(() => quote());
    db.queryOne = vi.fn(async () => undefined) as DbClient['queryOne'];
    await recordByokMediaValueWith(ports, { db, target, providerId: 'byok-acme', modelId: 'm', tokens: 10 });
    expect(db.exec).not.toHaveBeenCalled();
    db.queryOne = vi.fn(async () => ({ agentMeta: JSON.stringify(meta) })) as DbClient['queryOne'];
    mocks.scopeCurrent = false;
    await recordByokMediaValueWith(ports, { db, target, providerId: 'byok-acme', modelId: 'm', tokens: 10 });
    expect(db.exec).toHaveBeenCalledOnce();
    expect(ports.broadcastTurnCostPayload).not.toHaveBeenCalled();
  });

  it('leaves storage failures to the caller, which logs them once', async () => {
    db.exec = vi.fn(async () => { throw new Error('disk full', { cause: new Error('SQLITE_FULL') }); }) as DbClient['exec'];
    await expect(recordByokMediaValueWith(ports, { db, target, providerId: 'byok-acme', modelId: 'm', tokens: 10 }))
      .rejects.toThrow('disk full');
    expect(ports.broadcastTurnCostPayload).not.toHaveBeenCalled();
  });
});
