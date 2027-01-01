import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../maker-host', () => ({ getMaker: () => ({}) }));
vi.mock('../../maker-host/createDesktopProviderService', () => ({ getDesktopProviderService: () => ({ listProviders: vi.fn() }) }));
vi.mock('../../maker-host/provider-route', () => ({ hasCustomProviderKey: vi.fn() }));
vi.mock('../../im/shared/apiKey', () => ({ readXdGatewayApiKey: vi.fn() }));
const session = vi.hoisted(() => ({ owner: 'local:a:1', pending: false, mode: 'local', dataOwnerId: 'a' as string | null }));
vi.mock('../../appSessionState', () => ({
  activeOwnerScopeKey: () => session.owner,
  isAppSessionBoundaryPending: () => session.pending,
  getActiveAppSession: () => ({ mode: session.mode, dataOwnerId: session.dataOwnerId }),
}));

import { checkImSessionAuth } from '../../im/imSessionAuthCore';
import { createOfficialBindingControl, type OfficialBindingManager } from '../officialBindingControlCore';

function fixture(userScreenOpener = true) {
  const f = { account: 'a', opened: [] as string[], cancelled: [] as string[], selectReply: Promise.resolve(), duringAction: (_provider: string) => {} };
  const manager = {
    providerBindStart: vi.fn(() => true),
    providerBindCancel: vi.fn((provider: string) => { f.cancelled.push(provider); return true; }),
    providerBindConfirm: vi.fn(() => true),
    providerBindSelect: vi.fn(() => f.selectReply),
    openProviderAction: vi.fn(async (provider: string) => { f.duringAction(provider); return true; }),
    cancelPendingBind: vi.fn(),
    getTelegramBehavior: vi.fn(async () => ({ bindingId: 'b1', groupActivation: {} })),
    snapshot: () => ({ telegram: { binding: { state: 'confirmed', bindingId: 'b1', principalId: 'p1' } } }),
  } as unknown as OfficialBindingManager;
  const core = createOfficialBindingControl({
    manager: () => manager,
    captureAccount: () => {
      const account = f.account;
      return () => { if (f.account !== account) throw new Error('account changed'); };
    },
    listKnownGroups: async () => [{ chatId: '-1', chatName: 'G' }],
    userScreenOpener,
  });
  const open = (url: string) => { f.opened.push(url); };
  return { f, core, manager, open };
}

describe('official binding control (T5)', () => {
  it('drops the pending connect URL that arrives after switching to B and cancels only the original lane', async () => {
    const { f, core, open } = fixture();
    core.bindStart({ provider: 'telegram' });
    core.bindStart({ provider: 'discord' });
    f.account = 'b';
    expect(core.deliverUrl('telegram', 'https://t.me/x', open)).toBeUndefined();
    expect(f.opened).toHaveLength(0);
    core.bindCancel({ provider: 'telegram' });
    expect(f.cancelled).toEqual(['telegram']);
  });

  it('opens a URL only under the action or lane that asked for it and refuses unclaimed URLs', async () => {
    const { f, core, open } = fixture();
    core.bindStart({ provider: 'telegram' });
    f.account = 'b';
    f.duringAction = provider => core.deliverUrl(provider as 'telegram', 'https://t.me/action-b', open);
    await core.openAction({ provider: 'telegram', action: 'connect' });
    expect(core.deliverUrl('telegram', 'https://t.me/late-a', open)).toBeUndefined();
    expect(core.deliverUrl('discord', 'https://discord.com/unclaimed', open)).toBeUndefined();
    core.bindStart({ provider: 'discord' });
    core.cancelPendingBind();
    expect(core.deliverUrl('discord', 'https://discord.com/cleared', open)).toBeUndefined();
    expect(f.opened).toEqual(['https://t.me/action-b']);
  });

  it('opens the connect URL once for the same account', () => {
    const { core, f, open } = fixture();
    core.bindStart({ provider: 'telegram' });
    core.deliverUrl('telegram', 'https://t.me/x', open);
    expect(f.opened).toEqual(['https://t.me/x']);
  });

  it('confirms a link only for a named attempt and account and reports one that is no longer active', () => {
    const { core, manager } = fixture();
    const request = { provider: 'taptap', attemptId: 'attempt-1', principalId: '10001' };
    expect(core.bindConfirm(request)).toEqual({ hook: manager.snapshot() });
    expect(manager.providerBindConfirm).toHaveBeenCalledWith('taptap', 'attempt-1', '10001');
    expect(() => core.bindConfirm({ ...request, attemptId: undefined })).toThrow('INVALID_PARAMS');
    expect(() => core.bindConfirm({ ...request, principalId: undefined })).toThrow('INVALID_PARAMS');
    expect(manager.providerBindConfirm).toHaveBeenCalledOnce();
    vi.mocked(manager.providerBindConfirm).mockReturnValueOnce(false);
    expect(() => core.bindConfirm(request)).toThrow('HOOK_NOT_CONNECTED');
  });

  it('does not hand the select result to B when the reply lands after the switch', async () => {
    const { f, core } = fixture();
    let reply!: () => void;
    f.selectReply = new Promise<void>(done => { reply = done; });
    const selected = core.bindSelect({ provider: 'feishu', bindingId: 'b1' });
    f.account = 'b';
    reply();
    await expect(selected).rejects.toThrow('account changed');
  });

  it('refuses open-action on a Host without a user screen opener and never opens a browser', async () => {
    const { f, core, manager, open } = fixture(false);
    await expect(core.openAction({ provider: 'telegram', action: 'connect' })).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    expect(manager.openProviderAction).not.toHaveBeenCalled();
    core.bindStart({ provider: 'telegram' });
    expect(core.deliverUrl('telegram', 'https://t.me/x', open)).toBeUndefined();
    expect(f.opened).toHaveLength(0);
  });

  it('keeps the binding stability check for telegram groups and drops a list that lands after the switch', async () => {
    const { f, core, manager } = fixture();
    await expect(core.telegramGroupsList({ bindingId: 'b1' })).resolves.toEqual({ groups: [{ chatId: '-1', chatName: 'G', activation: 'mention' }] });
    await expect(core.telegramGroupsList({ bindingId: 'other' })).rejects.toThrow('HOOK_NOT_CONNECTED');
    vi.mocked(manager.getTelegramBehavior).mockImplementationOnce(async () => { f.account = 'b'; return { bindingId: 'b1', groupActivation: {} } as never; });
    await expect(core.telegramGroupsList({ bindingId: 'b1' })).rejects.toThrow('account changed');
  });
});

describe('IM session auth check (T5)', () => {
  function ports(assertCurrent?: () => void) {
    const listProviders = vi.fn(async () => [{ id: 'p1', name: 'Provider One' }]);
    const resolveDefaults = vi.fn(async () => ({ agentKind: 'pi', model: 'm', providerId: 'p1' }));
    return {
      listProviders,
      resolveDefaults,
      ports: {
        resolveDefaults: resolveDefaults as never,
        checkAuth: vi.fn(async (_row: unknown, _snapshot: unknown, deps: { listProviders(): Promise<unknown> }) => {
          await deps.listProviders();
          return { ok: true, missing: null };
        }),
        authDeps: { listProviders } as never,
        pluginEngineName: () => null,
        assertCurrent,
      },
    };
  }

  it('refreshes providers at most once for a normal check', async () => {
    const { listProviders, ports: p } = ports();
    await expect(checkImSessionAuth('telegram', {} as never, p)).resolves.toMatchObject({ ok: true, providerLabel: 'Provider One' });
    expect(listProviders).toHaveBeenCalledTimes(1);
  });

  it('checks the Desktop account boundary, a pending switch, a signed-out or empty profile and a missing database before the Telegram check refreshes providers', async () => {
    const { setCurrentDbClient, clearCurrentDbClient } = await import('../../localDb/client/current');
    const { checkTelegramSessionAuth } = await import('../../im/telegram/sessionAuth');
    setCurrentDbClient({} as never, 'user-a');
    const { listProviders, resolveDefaults, ports: p } = ports();
    resolveDefaults.mockImplementationOnce(async () => { setCurrentDbClient({} as never, 'user-b'); return { agentKind: 'pi', model: 'm', providerId: 'p1' }; });
    const check = () => checkTelegramSessionAuth({} as never, { resolveDefaults: p.resolveDefaults, checkAuth: p.checkAuth as never, authDeps: p.authDeps });
    await expect(check()).rejects.toThrow('OWNER_SCOPE_CHANGED');
    resolveDefaults.mockImplementationOnce(async () => { session.pending = true; return { agentKind: 'pi', model: 'm', providerId: 'p1' }; });
    await expect(check()).rejects.toThrow('OWNER_SCOPE_CHANGED');
    session.pending = false;
    resolveDefaults.mockImplementationOnce(async () => { session.owner = 'local:a:2'; return { agentKind: 'pi', model: 'm', providerId: 'p1' }; });
    await expect(check()).rejects.toThrow('OWNER_SCOPE_CHANGED');
    session.pending = true;
    await expect(check()).rejects.toThrow('OWNER_SCOPE_CHANGED');
    session.pending = false;
    for (const [mode, dataOwnerId] of [['signed-out', 'a'], ['local', null]] as const) {
      Object.assign(session, { mode, dataOwnerId });
      await expect(check()).rejects.toThrow('OWNER_SCOPE_CHANGED');
    }
    Object.assign(session, { mode: 'local', dataOwnerId: 'a' });
    clearCurrentDbClient();
    await expect(check()).rejects.toThrow('OWNER_SCOPE_CHANGED');
    expect(listProviders).not.toHaveBeenCalled();
    setCurrentDbClient({} as never, 'user-b');
    await check();
    expect(listProviders).toHaveBeenCalledTimes(1);
    clearCurrentDbClient();
  });

  it('triggers no provider refresh after the lease is revoked', async () => {
    let held = true;
    const { listProviders, resolveDefaults, ports: p } = ports(() => { if (!held) throw new Error('IM writer changed'); });
    resolveDefaults.mockImplementationOnce(async () => { held = false; return { agentKind: 'pi', model: 'm', providerId: 'p1' }; });
    await expect(checkImSessionAuth('discord', {} as never, p)).rejects.toThrow('IM writer changed');
    expect(listProviders).not.toHaveBeenCalled();
  });
});
