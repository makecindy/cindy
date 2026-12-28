import { expect, it, vi } from 'vitest';
import { readCompanionModel } from '../pluginCompanionModel.js';

const profile = { agentKind: 'claude-code', model: 'demo', providerId: '', fastMode: false, private: 'internal' };
const setup = (overrides = {}) => ({
  localIdentity: vi.fn(async () => ({ id: 'canonical' })),
  read: vi.fn(async () => ({ ...profile, ...overrides })),
  resolve: vi.fn(async (): Promise<string | null> => 'implicit'),
});

it('resolves an implicit local source for the effective model and projects only route fields', async () => {
  const deps = setup();
  expect(await readCompanionModel('ada', vi.fn(), deps)).toEqual({
    agentKind: 'cc', providerId: 'implicit', model: 'demo', effort: '', fastMode: false,
  });
  expect(deps.resolve).toHaveBeenCalledWith('claude-code', 'demo');
  expect(deps.read).toHaveBeenCalledWith('canonical');
});

it('returns an explicit ACP engine without resolving a builtin provider', async () => {
  const deps = setup({ agentKind: 'acp', providerId: 'plugin-engine' });
  await expect(readCompanionModel('ada', vi.fn(), deps)).resolves.toMatchObject({
    agentKind: 'acp', providerId: 'plugin-engine', model: 'demo',
  });
  expect(deps.resolve).not.toHaveBeenCalled();
  expect(deps.localIdentity).toHaveBeenCalledTimes(2);
});

it('keeps an explicit profile without resolving defaults', async () => {
  const deps = setup({ providerId: 'selected', agentDeviceId: 'other', effort: 'high', fastMode: 'ultrafast' });
  expect(await readCompanionModel('ada', vi.fn(), deps)).toMatchObject({
    providerId: 'selected', agentDeviceId: 'other', effort: 'high', fastMode: 'ultrafast',
  });
  expect(deps.resolve).not.toHaveBeenCalled();
});

it.each([{ agentDeviceId: 'remote' }, { agentKind: 'acp' }, { agentKind: 'unknown' }, { model: '' }])(
  'does not infer a local source for %j', async overrides => {
    const deps = setup(overrides);
    await expect(readCompanionModel('ada', vi.fn(), deps)).rejects.toThrow('TARGET_UNAVAILABLE');
    expect(deps.resolve).not.toHaveBeenCalled();
  },
);

it('rejects unresolved sources, rebound sessions and revoked access', async () => {
  const deps = setup();
  deps.resolve.mockResolvedValueOnce(null);
  await expect(readCompanionModel('ada', vi.fn(), deps)).rejects.toThrow('TARGET_UNAVAILABLE');
  deps.localIdentity.mockResolvedValueOnce({ id: 'old' });
  await expect(readCompanionModel('ada', vi.fn(), deps)).rejects.toThrow('TARGET_UNAVAILABLE');
  let allowed = true;
  deps.resolve.mockImplementationOnce(async () => { allowed = false; return 'implicit'; });
  await expect(readCompanionModel('ada', () => {
    if (!allowed) throw Error('PERMISSION_DENIED');
  }, deps)).rejects.toThrow('PERMISSION_DENIED');
});
