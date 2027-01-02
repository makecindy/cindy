import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BetaRecoveryAction, BetaRecoveryResult } from '../../shared/betaRecovery';
import { configureBetaRecovery, isBetaRecoveryAvailable, launchStartupBetaRecovery, registerBetaRecovery } from '../betaRecovery';

type Handler = (event: { sender: { id: number } }, action: BetaRecoveryAction) => Promise<BetaRecoveryResult>;
const deps = vi.hoisted(() => ({
  version: '0.2.0-beta', channel: true, host: false, personal: false, canary: false, packaged: true,
  register: vi.fn(), check: vi.fn(), prepare: vi.fn(), install: vi.fn(), plan: vi.fn(), write: vi.fn(),
  cancel: vi.fn(), arm: vi.fn(), apply: vi.fn(), history: vi.fn(), discard: vi.fn(), dismiss: vi.fn(),
  release: vi.fn(), report: vi.fn(), show: vi.fn(), error: vi.fn(),
}));
vi.mock('electron', () => ({
  app: {
    getVersion: () => deps.version,
    get isPackaged() { return deps.packaged; },
    getPath: () => process.cwd(),
    getName: () => 'Cindy',
  },
  ipcMain: { handle: deps.register },
  dialog: { showMessageBoxSync: deps.show, showErrorBox: deps.error },
}));
vi.mock('../../shared/brandRegion', () => ({ CURRENT_CINDY_REGION: 'cn' }));
vi.mock('../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: deps.check }));
vi.mock('../logger', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../i18n.desktop', () => ({ t: (key: string) => key }));
vi.mock('../host-client-mode', () => ({ isHostClientMode: () => deps.host }));
vi.mock('../cindy-make/versionRuntimeIdentity', () => ({ isCindyPersonalRuntime: () => deps.personal }));
vi.mock('../canaryFlagStore', () => ({ readState: () => deps.canary }));
vi.mock('../betaBuildState', () => ({ sameBetaBuild: () => false, noteBetaBuild: vi.fn() }));
vi.mock('../updateChannelStore', () => ({ isBetaChannelEnabled: () => deps.channel, writeEnableBeta: deps.write }));
vi.mock('../updateService', () => ({ prepareBetaRelease: deps.prepare, installBetaRelease: deps.install }));
vi.mock('../localDb/betaPlan', () => ({ planBetaRecovery: deps.plan }));
vi.mock('../localDb/betaHistory', () => ({ exportBetaHistory: deps.report }));
vi.mock('../localDb/betaRestore', () => ({
  BetaRestore: class {
    arm = deps.arm;
    apply = deps.apply;
    history = deps.history;
    discard = deps.discard;
    dismiss = deps.dismiss;
  },
}));
vi.mock('../localDb/betaBackupPin', () => ({ configureBetaBackupPin: vi.fn(), releaseBetaBackupPin: deps.release }));

const backup = { mode: 'backup', database: 'first', restoredAt: 1723000000000 };
let handler: Handler;
let owner: string | null;
const sender = { id: 1 };
const request = (action: BetaRecoveryAction, id = 1) => handler({ sender: id === 1 ? sender : { id } }, action);

beforeEach(() => {
  vi.resetAllMocks();
  Object.assign(deps, { channel: true, version: '0.2.0-beta', packaged: true, host: false, personal: false, canary: false });
  owner = 'first';
  deps.arm.mockReturnValue(deps.cancel);
  deps.plan.mockResolvedValue([backup]);
  deps.prepare.mockResolvedValue({ version: '0.1.0', schema: 178 });
  deps.install.mockImplementation(async (_v, _s, arm) => arm());
  registerBetaRecovery(() => owner, () => owner);
  expect(deps.register).toHaveBeenCalledWith('update-beta-recovery', expect.any(Function));
  handler = deps.register.mock.calls[0][1];
});

describe('desktop beta recovery admission', () => {
  it('keeps the normal stable boot free of downloads and recovery plans', async () => {
    deps.channel = false;
    deps.version = '0.1.0';
    const callbacks = configureBetaRecovery(false);
    expect(isBetaRecoveryAvailable()).toBe(false);
    callbacks.ownerDatabaseReady?.('first');
    expect(deps.release).toHaveBeenCalledWith('first');
    await expect(request('preview')).rejects.toThrow();
    expect(deps.prepare).not.toHaveBeenCalled();
    expect(deps.plan).not.toHaveBeenCalled();
  });

  it('does not release protection while running beta after opting out', () => {
    const callbacks = configureBetaRecovery(false);
    deps.channel = false;
    callbacks.ownerDatabaseReady?.('first');
    expect(deps.release).not.toHaveBeenCalled();
    expect(isBetaRecoveryAvailable()).toBe(true);
  });

  it.each(['host', 'personal', 'canary'] as const)('refuses unsupported %s profiles', async key => {
    deps[key] = true;
    expect(isBetaRecoveryAvailable()).toBe(false);
    await expect(request('preview')).rejects.toThrow();
    expect(deps.prepare).not.toHaveBeenCalled();
  });

  it('never reaches the stable-release download or install once this computer runs on the Host', async () => {
    await request('preview');
    expect(deps.prepare).toHaveBeenCalledTimes(1);
    deps.host = true;
    await expect(request('install')).rejects.toThrow();
    await expect(request('preview')).rejects.toThrow();
    expect(await launchStartupBetaRecovery()).toBe(false);
    expect(deps.prepare).toHaveBeenCalledTimes(1);
    expect(deps.install).not.toHaveBeenCalled();
    expect(deps.arm).not.toHaveBeenCalled();
  });

  it('rejects unknown actions, untrusted senders, changed owners and a second window', async () => {
    await expect(request('bad' as BetaRecoveryAction)).rejects.toThrow();
    deps.check.mockImplementationOnce(() => { throw new Error('untrusted'); });
    await expect(request('preview')).rejects.toThrow('untrusted');
    await request('preview');
    await expect(request('install', 2)).rejects.toThrow();
    await request('preview');
    owner = 'another';
    await expect(request('install')).rejects.toThrow();
    expect(deps.arm).not.toHaveBeenCalled();
    expect(deps.install).not.toHaveBeenCalled();
  });

  it('reports the most restrictive outcome without exposing account identifiers or paths', async () => {
    deps.plan.mockResolvedValue([backup, { database: 'second', mode: 'empty', restoredAt: null }]);
    expect(await request('preview')).toEqual({ available: true, plan: {
      version: '0.1.0', mode: 'empty', multiple: true, restoredAt: null,
    } });
    expect(deps.arm).not.toHaveBeenCalled();
    await request('install');
    expect(deps.arm).toHaveBeenCalledTimes(1);
    expect(deps.write).toHaveBeenCalledWith(false);
    await expect(request('install')).rejects.toThrow();
  });

  it('rejects any change in restore point after confirmation', async () => {
    await request('preview');
    deps.plan.mockResolvedValue([]);
    await expect(request('install')).rejects.toThrow();
    expect(deps.arm).not.toHaveBeenCalled();
    expect(deps.write).not.toHaveBeenCalled();
  });

  it('withdraws the request when the external updater fails to spawn', async () => {
    await request('preview');
    deps.install.mockImplementationOnce(async (_v, _s, arm) => {
      await arm();
      throw new Error('busy');
    });
    await expect(request('install')).rejects.toThrow();
    expect(deps.cancel).toHaveBeenCalledOnce();
    expect(deps.write.mock.calls).toEqual([[false], [true]]);
    expect(deps.apply).not.toHaveBeenCalled();
  });

  it('keeps startup cancellation non-destructive and installs only after confirmation', async () => {
    deps.show.mockReturnValueOnce(0).mockReturnValueOnce(1);
    expect(await launchStartupBetaRecovery()).toBe(false);
    expect(deps.install).not.toHaveBeenCalled();
    expect(await launchStartupBetaRecovery()).toBe(true);
    expect(deps.install).toHaveBeenCalledOnce();
  });

  it('restricts archive operations to the active owner and rejects a change during export', async () => {
    deps.history.mockReturnValue({ saved: 'private', prompt: true, restoredAt: null });
    expect(await request('status')).toEqual({ available: true, history: { prompt: true, restoredAt: null } });
    deps.report.mockImplementation(async () => { owner = null; return 'report'; });
    await expect(request('export')).rejects.toThrow();
    expect(deps.report).toHaveBeenCalledOnce();
    await expect(request('discard')).rejects.toThrow();
    expect(deps.discard).not.toHaveBeenCalled();
  });

  it('requires a fresh status before deleting another archive', async () => {
    deps.history.mockReturnValue({ saved: 'first-archive', prompt: true, restoredAt: null });
    await request('status');
    await request('discard');
    deps.history.mockReturnValue({ saved: 'older-archive', prompt: false, restoredAt: null });
    await expect(request('discard')).rejects.toThrow();
    expect(deps.discard).toHaveBeenCalledOnce();
  });
});
