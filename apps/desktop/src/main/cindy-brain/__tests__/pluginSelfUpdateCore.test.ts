import { describe, expect, it, vi } from 'vitest';
import type { GithubPluginRelease, GithubPluginReleaseCheck } from '../../../shared/githubPluginRelease';
import { currentPluginInteractionGuard, leavePluginInteraction, runPluginInteraction } from '../pluginInteractionCommandsCore';
import type { InstalledGhost } from '../../../shared/ghost';
import { PLUGIN_SELF_UPDATE_INTERVAL_MS, createPluginSelfUpdate, pluginSelfUpdateTarget, type PluginSelfUpdatePorts } from '../pluginSelfUpdateCore';

const release: GithubPluginRelease = { version: '1.1.0', assetId: 7, sha256: 'a'.repeat(64), size: 10, prerelease: false };
const available: GithubPluginReleaseCheck = { status: 'available', release };
const live = () => true;

type Ports = PluginSelfUpdatePorts<{ version: string }, string>;

function setup(overrides: Partial<Ports> = {}) {
  const ports = {
    target: vi.fn<Ports['target']>(() => ({ version: '1.0.0' })),
    isBusy: vi.fn<Ports['isBusy']>(() => false),
    check: vi.fn<Ports['check']>(async () => ({ check: available, access: 'access' })),
    install: vi.fn<Ports['install']>(async (_target, _release, _access, ready) => { await ready(); return true; }),
    needsConsent: (error: unknown) => error instanceof RangeError,
    detach: (work: () => void) => work(),
    failed: vi.fn<Ports['failed']>(),
    now: vi.fn<Ports['now']>(() => 1_000),
    ...overrides,
  };
  return { ports, update: createPluginSelfUpdate(ports) };
}

describe('plugin self-update eligibility', () => {
  const ghost: InstalledGhost = {
    manifest: { schemaVersion: 3, id: 'one', name: 'One', version: '1.0.0', kind: 'chip', entry: 'main.js', minCindyVersion: '0.1.180',
      settingsHtml: 'settings.html', githubRelease: 'Example/Plugin', selfUpdate: true },
    dir: '/plugins/_ns/local/one', enabled: true, namespace: 'local', namespaceState: 'confirmed',
    approval: { state: 'approved', revision: 'r1' }, approvedSelfUpdate: 'example/plugin',
  };

  it('needs the approved repository on a confirmed local installation', () => {
    expect(pluginSelfUpdateTarget(ghost)).toMatchObject({ repository: 'example/plugin', version: '1.0.0' });
    const { approvedSelfUpdate: _grant, ...withoutGrant } = ghost;
    for (const other of [null, withoutGrant, { ...ghost, approvedSelfUpdate: 'other/plugin' }, { ...ghost, enabled: false },
      { ...ghost, namespace: 'acme' }, { ...ghost, namespaceState: 'pending' as const },
      { ...ghost, approval: { state: 'legacy-unapproved' as const } }]) {
      expect(pluginSelfUpdateTarget(other)).toBeNull();
    }
  });
});

describe('plugin self-update', () => {
  it('answers before the installation replaces the plugin that asked', async () => {
    const steps: string[] = [];
    const placed = Promise.withResolvers<boolean>();
    const { ports, update } = setup({
      install: async (_target, _release, access, ready) => {
        steps.push(`verified with ${access}`);
        await ready();
        steps.push('stop plugin');
        return placed.promise;
      },
    });
    await expect(update('one', live)).resolves.toEqual({ ok: true, status: 'updating', version: '1.1.0' });
    expect(steps).toEqual(['verified with access']);
    await vi.waitFor(() => expect(steps).toContain('stop plugin'));
    vi.mocked(ports.now).mockReturnValue(1_000 + PLUGIN_SELF_UPDATE_INTERVAL_MS);
    await expect(update('one', live)).resolves.toEqual({ ok: false, errorCode: 'UPDATE_IN_PROGRESS' });
    placed.resolve(true);
    await vi.waitFor(async () => expect(await update('one', live)).toMatchObject({ ok: true }));
  });

  it('does not tie the installation to the page that requested it', async () => {
    let alive = true;
    let guarded: unknown = 'unset';
    const { update } = setup({
      detach: leavePluginInteraction,
      install: async (_target, _release, _access, ready) => {
        await ready();
        alive = false;
        guarded = currentPluginInteractionGuard();
        return true;
      },
    });
    const check = () => { if (!alive) throw new Error('page closed'); };
    await expect(runPluginInteraction(check, () => update('one', live))).resolves.toMatchObject({ status: 'updating' });
    await vi.waitFor(() => expect(alive).toBe(false));
    expect(guarded).toBeUndefined();
  });

  it('leaves extra permissions and failures to the user without replacing anything', async () => {
    const consent = setup({ install: async () => { throw new RangeError('more permissions'); } });
    await expect(consent.update('one', live)).resolves.toEqual({ ok: false, errorCode: 'CONSENT_REQUIRED', version: '1.1.0' });
    expect(consent.ports.failed).not.toHaveBeenCalled();
    const cause = new Error('digest mismatch');
    const broken = setup({ install: async () => { throw cause; } });
    await expect(broken.update('one', live)).resolves.toEqual({ ok: false, errorCode: 'UPDATE_FAILED', version: '1.1.0' });
    expect(broken.ports.failed).toHaveBeenCalledWith('one', cause);
    const offline = setup({ check: async () => { throw cause; } });
    await expect(offline.update('one', live)).resolves.toEqual({ ok: false, errorCode: 'UPDATE_FAILED' });
    const lost = setup({ install: async () => false });
    await expect(lost.update('one', live)).resolves.toEqual({ ok: false, errorCode: 'RELEASE_UNAVAILABLE', version: '1.1.0' });
  });

  it('refuses ineligible, stale and busy callers before touching GitHub', async () => {
    const { ports, update } = setup();
    vi.mocked(ports.target).mockReturnValueOnce(null);
    await expect(update('one', live)).resolves.toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
    await expect(update('one', () => false)).resolves.toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
    vi.mocked(ports.isBusy).mockReturnValueOnce(true);
    await expect(update('one', live)).resolves.toEqual({ ok: false, errorCode: 'PLUGIN_BUSY' });
    expect(ports.check).not.toHaveBeenCalled();
  });

  it('rechecks the caller and its running tools after the release lookup', async () => {
    const { ports, update } = setup();
    vi.mocked(ports.isBusy).mockReturnValueOnce(false).mockReturnValueOnce(true);
    await expect(update('one', live)).resolves.toEqual({ ok: false, errorCode: 'PLUGIN_BUSY', version: '1.1.0' });
    const current = vi.fn(() => true).mockReturnValueOnce(true).mockReturnValueOnce(false);
    await expect(update('two', current)).resolves.toEqual({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(ports.install).not.toHaveBeenCalled();
  });

  it('keeps the installed version when a tool call starts during the download', async () => {
    const replaced = vi.fn();
    const { ports, update } = setup({
      install: async (_target, _release, _access, ready) => { await ready(); replaced(); return true; },
    });
    vi.mocked(ports.isBusy).mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(true);
    await expect(update('one', live)).resolves.toEqual({ ok: false, errorCode: 'PLUGIN_BUSY', version: '1.1.0' });
    await vi.waitFor(() => expect(ports.failed).toHaveBeenCalledOnce());
    expect(replaced).not.toHaveBeenCalled();
  });

  it('keeps the installed version when a tool call starts while the answer is on its way', async () => {
    const replaced = vi.fn();
    const { ports, update } = setup({
      install: async (_target, _release, _access, ready) => { await ready(); replaced(); return true; },
    });
    vi.mocked(ports.isBusy).mockReturnValueOnce(false).mockReturnValueOnce(false)
      .mockReturnValueOnce(false).mockReturnValueOnce(true);
    await expect(update('one', live)).resolves.toMatchObject({ status: 'updating' });
    await vi.waitFor(() => expect(ports.failed).toHaveBeenCalledOnce());
    expect(replaced).not.toHaveBeenCalled();
  });

  it('limits lookups per plugin and reports an already current version', async () => {
    const { ports, update } = setup({ check: vi.fn<Ports['check']>(async () => ({ check: { status: 'current', release }, access: '' })) });
    await expect(update('one', live)).resolves.toEqual({ ok: true, status: 'current', version: '1.0.0' });
    await expect(update('one', live)).resolves.toEqual({ ok: false, errorCode: 'RATE_LIMITED' });
    await expect(update('two', live)).resolves.toMatchObject({ status: 'current' });
    vi.mocked(ports.now).mockReturnValue(1_000 + PLUGIN_SELF_UPDATE_INTERVAL_MS);
    await expect(update('one', live)).resolves.toMatchObject({ status: 'current' });
    expect(ports.check).toHaveBeenCalledTimes(3);
  });
});
