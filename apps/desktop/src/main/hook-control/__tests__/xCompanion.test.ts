import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionModelUnavailableError } from '../../maker-ipc/sessionExecutionSelection';
import { CompanionDispatchFailure } from '../companionDispatchFailure';
import { resolveOfficialCompanionTarget } from '../xCompanion';

const state = vi.hoisted(() => ({
  rows: [] as unknown[][],
  ensure: vi.fn(),
}));

vi.mock('../../localDb/client/current', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({ from: () => ({ where: () => ({ limit: async () => state.rows.shift() ?? [] }) }) }),
    },
  }),
}));
vi.mock('../../localDb/ipc/bots', () => ({ ensureBotChannelLaneSession: state.ensure }));
vi.mock('../../companion-cloud/homes', () => ({ isCompanionShadowed: () => false }));
vi.mock('../../im/shared/openChannelSession', () => ({ captureChannelAccount: () => () => undefined }));

const ACTIVE = [{ status: 'active', displayName: 'Nova' }];

beforeEach(() => {
  state.rows = [];
  state.ensure.mockReset();
});

describe('resolveOfficialCompanionTarget 失败分类', () => {
  it.each([
    {
      label: '伙伴模型的来源已断开',
      profile: ACTIVE,
      lane: () => Promise.reject(Object.assign(
        new SessionModelUnavailableError('codex 当前没有已连接的供应商提供模型 "byok-example/model-a"'),
        { code: 'PROVIDER_ROUTE_UNAVAILABLE' },
      )),
      expected: { reason: 'model-unavailable', companionName: 'Nova' },
    },
    {
      label: '伙伴没有可用模型',
      profile: ACTIVE,
      lane: async () => ({ ok: false, errorCode: 'NO_MODEL', message: '伙伴还没有可用模型' }),
      expected: { reason: 'no-model', companionName: 'Nova' },
    },
    {
      label: '建专线时伙伴已停用',
      profile: ACTIVE,
      lane: async () => ({ ok: false, errorCode: 'BOT_UNAVAILABLE', message: '伙伴当前不可用' }),
      expected: { reason: 'companion-unavailable', companionName: 'Nova' },
    },
    {
      label: '伙伴资料已暂停',
      profile: [{ status: 'paused', displayName: 'Nova' }],
      lane: async () => ({ ok: true, sessionId: 'never', created: false }),
      expected: { reason: 'companion-unavailable', companionName: null },
    },
  ])('$label', async ({ profile, lane, expected }) => {
    state.rows = [profile];
    state.ensure.mockImplementation(lane);
    const failure = await resolveOfficialCompanionTarget('slack', 'bot-one', 'slack:dm:principal').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(CompanionDispatchFailure);
    expect(failure).toMatchObject(expected);
  });

  it('其他失败原样抛出, 不归为伙伴可处理的失败', async () => {
    const original = new Error('disk full');
    state.rows = [ACTIVE];
    state.ensure.mockRejectedValue(original);
    await expect(resolveOfficialCompanionTarget('slack', 'bot-one', 'slack:dm:principal')).rejects.toBe(original);
  });
});
