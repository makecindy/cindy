import { describe, expect, it, vi } from 'vitest';
import { createAppSettingsService } from '../../app-settings/service.js';
import type { BotModelRoute } from '../../../shared/botModelChain.js';
import { createTeammateDefaultModelSettingsSection, type TeammateDefaultModelSettingsDeps } from '../teammateDefaultModelSettings.js';

const opus: BotModelRoute = { harness: 'claude', providerId: 'anthropic', model: 'claude-opus-4-6', effort: 'high', fastMode: false };
const appDefault: BotModelRoute = { harness: 'codex', providerId: 'openai', model: 'gpt-5.5', effort: 'medium', fastMode: false };

function setup(overrides: Partial<TeammateDefaultModelSettingsDeps> = {}) {
  let chain: BotModelRoute[] | null = null;
  let ownerCurrent = true;
  const deps: TeammateDefaultModelSettingsDeps = {
    readState: async () => ({ value: { modelChain: chain ?? [appDefault] }, isCustomized: chain !== null }),
    write: vi.fn(async (next, options) => { options.assertWritable?.(); chain = next; }),
    reset: vi.fn(async (options) => { options.assertWritable?.(); chain = null; }),
    resolve: vi.fn(async (selections) => selections[0]!.id === 'claude-code:anthropic:claude-opus-4-6'
      ? { ok: true as const, routes: [opus] }
      : { ok: false as const, message: 'Model route or settings are unavailable' }),
    captureOwner: () => ({ assertCurrent: () => { if (!ownerCurrent) throw new Error('owner changed'); } }),
    ...overrides,
  };
  const service = createAppSettingsService([createTeammateDefaultModelSettingsSection(deps)]);
  return { deps, run: (input: Parameters<typeof service>[0]) => service(input, async () => {}), switchOwner: () => { ownerCurrent = false; } };
}

describe('teammate-default-model settings section', () => {
  it('reads the effective buddy default and whether it follows the app default', async () => {
    const { run } = setup();
    expect(await run({ operation: 'get', section: 'teammate-default-model' })).toMatchObject({
      state: { value: { modelChain: [appDefault] }, isCustomized: false, followsAppDefault: true },
    });
  });

  it('saves one enabled route through the shared buddy model resolver, and reset follows the app default again', async () => {
    const { run, deps } = setup();
    const saved = await run({ operation: 'update', section: 'teammate-default-model', patch: { modelChain: [{ id: 'claude-code:anthropic:claude-opus-4-6' }] } });
    expect(saved).toMatchObject({ state: { value: { modelChain: [opus] }, isCustomized: true } });
    expect(deps.write).toHaveBeenCalledWith([opus], expect.any(Object));
    expect(await run({ operation: 'reset', section: 'teammate-default-model' })).toMatchObject({ state: { followsAppDefault: true } });
  });

  it('rejects unavailable routes and more than one route without writing', async () => {
    const { run, deps } = setup();
    expect(await run({ operation: 'update', section: 'teammate-default-model', patch: { modelChain: [{ id: 'missing' }] } }))
      .toMatchObject({ ok: false, errorCode: 'MODEL_NOT_AVAILABLE' });
    expect(await run({ operation: 'update', section: 'teammate-default-model', patch: { modelChain: [{ id: 'a' }, { id: 'b' }] } }))
      .toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(deps.write).not.toHaveBeenCalled();
  });

  it('does not write after the account changed during the lookup', async () => {
    const { run, deps, switchOwner } = setup();
    vi.mocked(deps.resolve).mockImplementationOnce(async () => { switchOwner(); return { ok: true, routes: [opus] }; });
    await expect(run({ operation: 'update', section: 'teammate-default-model', patch: { modelChain: [{ id: 'x' }] } })).rejects.toThrow('owner changed');
    expect(deps.write).not.toHaveBeenCalled();
  });
});
