// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { runAppAction } from '..';
import { APP_ACTIONS } from '../../../shared/appActions';
import { appActionRisk, type AppActionDefinition } from '../../../shared/appActions/define';

const run = (id: string, args: unknown) => runAppAction({ id, args });
const shareCommand = vi.fn();
const setEnabled = vi.fn(async () => ({}));
const setProjectEnabled = vi.fn(async (_dir: string, _id: string, _enabled: boolean): Promise<void> => undefined);
const prepareAdb = vi.fn(async () => undefined);
let androidEnabled = false;

beforeEach(() => {
  vi.resetAllMocks();
  androidEnabled = false;
  setEnabled.mockImplementation(async () => { androidEnabled = true; return {}; });
  setProjectEnabled.mockImplementation(async (_dir, _id, enabled) => { androidEnabled = enabled; });
  Object.assign(window, { electronAPI: {
    providerShare: { command: shareCommand },
    maker: {
      listProviders: async () => ({ providers: [{ id: 'relay' }] }),
      plugins: {
        list: async () => [{ id: 'android', name: 'Android', essential: false, productDefaultEnabled: false, effectiveEnabled: androidEnabled }],
        setEnabled, setProjectEnabled,
      },
      android: { prepareAdb },
    },
  } });
});

const limit = (maxTokens: number | null) => ({ version: 1, status: 'ok',
  tokenLimit: maxTokens === null ? null : { basis: 'member-input-output-30d', enabled: true, maxTokens } });

describe('the usage limit of my other computers', () => {
  it('asks before it is raised or removed, and refuses to raise it without that confirmation', async () => {
    const definition = APP_ACTIONS['share.own-limit.update'] as AppActionDefinition;
    const risk = (args: Record<string, unknown>) => appActionRisk(definition, definition.input.parse(args));
    expect(risk({ providerId: 'relay', maxTokens: null, loosen: true })).toBe('confirm');
    expect(risk({ providerId: 'relay', maxTokens: 10, loosen: false })).toBe('change');
    shareCommand.mockResolvedValue(limit(100));
    await expect(run('share.own-limit.update', { providerId: 'relay', maxTokens: null, loosen: false })).resolves
      .toMatchObject({ ok: false, code: 'LOOSENS_LIMIT' });
    expect(shareCommand).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'set-owner-token-limit' }));
  });

  it('lowers it without asking', async () => {
    shareCommand.mockImplementation(async ({ action, tokenLimit }) =>
      action === 'get-owner-token-limit' ? limit(100) : { version: 1, status: 'ok', tokenLimit });
    await expect(run('share.own-limit.update', { providerId: 'relay', maxTokens: 50, loosen: false })).resolves
      .toMatchObject({ ok: true, result: { maxTokens: 50 } });
  });
});

describe('how long idle remote tasks are kept', () => {
  const current = { perDevice: 2, total: 5, idleMinutes: 30, guestHomeRetentionEnabled: false };
  beforeEach(() => {
    shareCommand.mockImplementation(async ({ action, limits }) =>
      ({ value: action === 'get-run-limits' ? current : { ...current, ...limits } }));
  });

  it.each([60, 0])('refuses %s minutes unless the user is asked, because tasks would be kept longer', async idleMinutes => {
    await expect(run('share.run-limits.update', { loosen: false, idleMinutes })).resolves
      .toMatchObject({ ok: false, code: 'LOOSENS_LIMIT' });
    expect(shareCommand).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'set-run-limits' }));
  });

  it('shortens it without asking', async () => {
    await expect(run('share.run-limits.update', { loosen: false, idleMinutes: 10 })).resolves
      .toMatchObject({ ok: true, result: { value: { idleMinutes: 10 } } });
  });
});

describe('a wallpaper picked by path', () => {
  it('asks the user, while the picker window needs no confirmation', () => {
    const definition = APP_ACTIONS['wallpaper.import'] as AppActionDefinition;
    const risk = (args: Record<string, unknown>) => appActionRisk(definition, definition.input.parse(args));
    expect(risk({ file: '/Users/someone/photo.png' })).toBe('confirm');
    expect(risk({})).toBe('change');
  });
});

describe('Android automation for one project', () => {
  it('changes only that project and leaves the default for other projects alone', async () => {
    await expect(run('builtin-tools.update', { id: 'android', enabled: true, workingDir: '/work/project' })).resolves
      .toMatchObject({ ok: true, result: { enabled: true } });
    expect(setProjectEnabled).toHaveBeenCalledExactlyOnceWith('/work/project', 'android', true);
    expect(setEnabled).not.toHaveBeenCalled();
    expect(prepareAdb).toHaveBeenCalledOnce();
  });

  it('still changes the default when no project is given', async () => {
    await expect(run('builtin-tools.update', { id: 'android', enabled: true })).resolves.toMatchObject({ ok: true });
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith('android', true);
    expect(setProjectEnabled).not.toHaveBeenCalled();
  });
});

describe('changing a connection after the account was switched', () => {
  it.each([
    ['provider.run-location', { providerId: 'relay', computerId: null }, 'setProviderRunLocation'],
    ['provider.remote-access', { providerId: 'relay', enabled: false }, 'setProviderRemoteAccess'],
    ['provider.update', { providerId: 'relay', hidden: true }, 'setModelDisable'],
  ])('%s writes nothing into the newly active account', async (id, args, setter) => {
    const write = vi.fn();
    Object.assign((window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI.maker, {
      listProviders: async () => { setDataOwnerGeneration('account-b', 2); return { providers: [{ id: 'relay', connected: true, models: {}, auth: { method: 'none' } }] }; },
      [setter]: write });
    setDataOwnerGeneration('account-a', 1);
    await expect(run(id, args)).resolves.toMatchObject({ ok: false, code: 'OWNER_CHANGED' });
    expect(write).not.toHaveBeenCalled();
  });
});

describe('other writes after the account was switched', () => {
  it.each([
    ['share.revoke-link', { linkId: 'link-1' }],
    ['share.create-link', { providerId: 'relay' }],
  ])('%s does not send its command to the newly active account', async (id, args) => {
    setDataOwnerGeneration('account-a', 1);
    shareCommand.mockImplementation(async ({ action }) => {
      if (action === 'list') return { shares: [{ providerId: 'relay', links: [{ linkId: 'link-1' }], members: [] }] };
      return { version: 1, status: 'ok' };
    });
    Object.assign((window as unknown as { electronAPI: { maker: Record<string, unknown> } }).electronAPI.maker, {
      listProviders: async () => { setDataOwnerGeneration('account-b', 2); return { providers: [{ id: 'relay', connected: true, models: {}, auth: { method: 'none' } }] }; } });
    const reply = await run(id, args);
    expect(reply).toMatchObject({ ok: false });
    expect(shareCommand).not.toHaveBeenCalledWith(expect.objectContaining({ action: id === 'share.revoke-link' ? 'revoke-link' : 'create-link' }));
  });
});
