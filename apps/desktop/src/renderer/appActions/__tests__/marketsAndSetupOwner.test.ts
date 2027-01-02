// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAccountActions } from '@/contexts/accountActions';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { awaitSlimmingRestart } from '@/lib/databaseSlimming';
import { runAppAction } from '..';

const previewSetup = vi.hoisted(() => vi.fn());
const applySelectedSetup = vi.hoisted(() => vi.fn());
vi.mock('@/features/setup-migration/applySetup', () => ({ previewSetup, applySelectedSetup }));

const run = (id: string, args: unknown) => runAppAction({ id, args });
const leaky = { name: 'team', addedAt: 'now', lastSyncedAt: null, lastRevision: null, pluginCount: 1, skippedCount: 0,
  unreadableCount: 0, status: 'ok', errorCode: null,
  source: { type: 'git', url: 'https://ghp_secret123@github.com/acme/plugins.git', sparsePaths: [] } };
const restartOutcome = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  setDataOwnerGeneration('account-a', 1);
  registerAccountActions({ mode: 'cloud', user: null, listAccounts: vi.fn(), logout: vi.fn(), switchAccount: vi.fn() });
  Object.assign(window, { electronAPI: {
    pluginMarket: { listSources: async () => [leaky], addSource: async () => leaky, refreshSource: async () => leaky,
      removeSource: async () => undefined, gitPreflight: async () => ({ ok: true }) },
    localDb: { maintenance: { restartOutcome } },
  } });
});
afterEach(() => { vi.useRealTimers(); });

describe('plugin markets added with a private address', () => {
  it('never hands the access token back to the model', async () => {
    for (const [id, args] of [['plugin-markets.read', {}], ['plugin-markets.add', { source: 'https://github.com/acme/plugins.git' }],
      ['plugin-markets.refresh', { name: 'team' }], ['plugin-markets.remove', { name: 'team' }]] as const) {
      const reply = await run(id, args);
      expect(reply, id).toMatchObject({ ok: true });
      expect(JSON.stringify(reply), id).not.toContain('ghp_secret123');
      expect(JSON.stringify(reply), id).toContain('github.com/acme/plugins.git');
    }
  });
});

describe('applying a settings migration previewed earlier', () => {
  const plan = { planId: 'plan-1', source: { name: '书房 Mac' }, unavailable: [], plugins: [], skills: [], providers: [], mcpServers: [],
    builtinTools: [], access: [], sshHosts: [], settings: [{ key: 'settings:theme', id: 'theme', state: 'ready' }], rendererPrefs: null, secrets: null };

  it('writes nothing into another account after the account was switched', async () => {
    previewSetup.mockResolvedValue(plan);
    await expect(run('setup-migration.preview', { deviceId: 'mac' })).resolves.toMatchObject({ ok: true });
    setDataOwnerGeneration('account-b', 2);
    await expect(run('setup-migration.apply', { planId: 'plan-1', keys: ['settings:theme'] })).resolves
      .toMatchObject({ ok: false, code: 'OWNER_CHANGED' });
    setDataOwnerGeneration('account-a', 3);
    await expect(run('setup-migration.apply', { planId: 'plan-1', keys: ['settings:theme'] })).resolves.toMatchObject({ ok: false });
    expect(applySelectedSetup).not.toHaveBeenCalled();
  });

  it('still applies for the same account', async () => {
    previewSetup.mockResolvedValue({ ...plan, planId: 'plan-2' });
    applySelectedSetup.mockResolvedValue({ results: [{ key: 'settings:theme', outcome: 'applied' }], checklist: [], prefsChanged: false });
    await run('setup-migration.preview', { deviceId: 'mac' });
    await expect(run('setup-migration.apply', { planId: 'plan-2', keys: ['settings:theme'] })).resolves.toMatchObject({ ok: true });
    expect(applySelectedSetup).toHaveBeenCalledOnce();
  });
});

describe('waiting for Cindy to restart after scheduling a cleanup', () => {
  it('retries slowly and gives up at the deadline instead of hammering the main process', async () => {
    vi.useFakeTimers();
    restartOutcome.mockRejectedValue(new Error('[RESULT_UNKNOWN] pending'));
    const waiting = awaitSlimmingRestart('attempt', () => true, 60_000);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(waiting).resolves.toBeNull();
    expect(restartOutcome.mock.calls.length).toBeGreaterThan(5);
    expect(restartOutcome.mock.calls.length).toBeLessThan(40);
  });

  it('returns the outcome as soon as the restart reports one', async () => {
    restartOutcome.mockResolvedValue({ outcome: 'accepted' });
    await expect(awaitSlimmingRestart('attempt', () => true)).resolves.toBe('accepted');
  });
});

describe('a private address kept with a token in its query', () => {
  it('is shown without the query', async () => {
    const withQuery = { ...leaky, source: { type: 'git', url: 'https://github.com/acme/plugins.git?access_token=ghp_query456', sparsePaths: [] } };
    Object.assign(window.electronAPI.pluginMarket, { listSources: async () => [withQuery] });
    const reply = await run('plugin-markets.read', {});
    expect(JSON.stringify(reply)).not.toContain('ghp_query456');
    expect(JSON.stringify(reply)).toContain('github.com/acme/plugins.git');
  });
});
