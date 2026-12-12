import { describe, expect, it, vi } from 'vitest';

import type { Catalog } from '@cindy/model-providers';

vi.mock('../model-context-limit-store.js', () => ({
  readModelContextLimit: () => null,
  readModelContextLimits: () => ({}),
  writeModelContextLimit: vi.fn(),
  isModelContextLimitCustomized: () => false,
}));

import { createSessionContextBudget } from '../sessionContextBudgetCore';

const catalog: Pick<Catalog, 'providers'> = {
  providers: [
    {
      id: 'xd',
      routing: { 'claude-code': {} },
      models: {
        'claude-code': [
          {
            id: 'long-window-model',
            name: 'Long Window Model',
            contextWindow: 200_000,
            contextWindowMax: 1_000_000,
            contextWindowVerified: true,
          },
        ],
      },
    },
  ],
} as unknown as Pick<Catalog, 'providers'>;

const route = { agentKind: 'claude-code' as const, providerId: 'xd', model: 'long-window-model' };

function createBudget(input: {
  session?: number | null;
  bot?: number | null;
  botFails?: boolean;
  withoutBotPort?: boolean;
}) {
  const readBot = vi.fn(() => {
    if (input.botFails) throw new Error('bot profile unreadable');
    return input.bot ?? null;
  });
  const warnings = vi.fn();
  const budget = createSessionContextBudget({
    resolveContextProviderId: () => 'xd',
    readSessionContextWindowBudget: () => input.session ?? null,
    ...(input.withoutBotPort ? {} : { readBotContextWindowBudget: readBot }),
    logger: { warn: warnings },
  });
  return { budget, readBot, warnings };
}

async function apply(
  input: Parameters<typeof createBudget>[0],
  explicit?: number | null,
): Promise<{ value: number | undefined; readBot: ReturnType<typeof vi.fn>; warnings: ReturnType<typeof vi.fn> }> {
  const { budget, readBot, warnings } = createBudget(input);
  const opts: { contextWindowBudget?: number | null } = explicit === undefined
    ? {}
    : { contextWindowBudget: explicit };
  const createOpts = { ...opts, ...route };
  await budget.applySessionContextWindowBudgetToCreateOpts('session-1', createOpts, catalog);
  return { value: createOpts.contextWindowBudget ?? undefined, readBot, warnings };
}

describe('buddy context window budget precedence', () => {
  it('prefers the explicit budget and never reads the buddy profile', async () => {
    const { value, readBot } = await apply({ session: null, bot: 800_000 }, 300_000);
    expect(value).toBe(300_000);
    expect(readBot).not.toHaveBeenCalled();
  });

  it('prefers the saved task budget over the buddy default', async () => {
    const { value, readBot } = await apply({ session: 250_000, bot: 800_000 });
    expect(value).toBe(250_000);
    expect(readBot).not.toHaveBeenCalled();
  });

  it('falls back to the buddy default only when neither of the first two is set', async () => {
    const { value, readBot } = await apply({ session: null, bot: 500_000 });
    expect(value).toBe(500_000);
    expect(readBot).toHaveBeenCalledTimes(1);
    expect(readBot).toHaveBeenCalledWith('session-1');
  });

  it('still clamps the buddy default by the catalog physical max', async () => {
    expect((await apply({ bot: 4_000_000 })).value).toBe(1_000_000);
  });

  it('leaves the field out when the buddy default is unset, unreadable, or the port is absent', async () => {
    expect((await apply({ bot: null })).value).toBeUndefined();
    expect((await apply({ botFails: true })).value).toBeUndefined();
    expect((await apply({ withoutBotPort: true })).value).toBeUndefined();
  });

  it('keeps a broken buddy profile from failing the start (fail-open with a warning)', async () => {
    const { value, warnings } = await apply({ botFails: true });
    expect(value).toBeUndefined();
    expect(warnings).toHaveBeenCalledWith('bot context window budget read failed', expect.objectContaining({ sessionId: 'session-1' }));
  });
});

describe('buddy budget in the runtime reconcile read', () => {
  it('falls back to the buddy default when the task has no saved budget', async () => {
    const { budget } = createBudget({ session: null, bot: 500_000 });
    await expect(budget.readEffectiveStoredContextWindowBudget('session-1')).resolves.toBe(500_000);
  });

  it('keeps the saved task budget and never queries the buddy profile', async () => {
    const { budget, readBot } = createBudget({ session: 250_000, bot: 800_000 });
    await expect(budget.readEffectiveStoredContextWindowBudget('session-1')).resolves.toBe(250_000);
    expect(readBot).not.toHaveBeenCalled();
  });

  it('reports no effective budget when neither is set or the buddy port is absent', async () => {
    await expect(createBudget({ session: null, bot: null }).budget
      .readEffectiveStoredContextWindowBudget('session-1')).resolves.toBeNull();
    await expect(createBudget({ session: null, bot: 500_000, withoutBotPort: true }).budget
      .readEffectiveStoredContextWindowBudget('session-1')).resolves.toBeNull();
  });
});
