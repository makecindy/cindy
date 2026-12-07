import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ORCA_WORKER_PROJECT_REJECTION_MESSAGES } from '../../../shared/orca-worker-project';
import { remoteWorkerProjectFailure } from '../../../renderer/features/cc-agent/collaborationErrors';
import { throwOrcaServiceFailure } from '../orcaServiceFailure';
import { gitExec } from '../../worktree/gitExec';
import { createWorktree, awaitBackgroundCheckout, getForSession } from '../../worktree/WorktreeManager';
import { createLogger } from '../../logger';
import { MAKER_INVOKE } from '../channels';
import { isDeviceLinkInvoke, runDeviceLinkInvokeContext, type DeviceLinkInvokeContext } from '../../device-link/invoke-context';
import {
  createWorkerWorktree,
  resolveWorkerWorktreeSource,
  resolveWorkerWorktreeSourceSelection,
  getWorkerOwnedWorktree,
  probeWorkerProject,
  readWorkerProjectContext,
} from '../orcaWorkerProject';
import { createOrcaWorkerProjectHandlers } from '../orcaWorkerProjectHandlers';

// CI #12846: unit probes must not start unbounded synchronous Git processes.
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  execFile: vi.fn(() => { throw new Error('Unexpected native process in Worker project unit test'); }),
  execFileSync: vi.fn(() => { throw new Error('Unexpected native process in Worker project unit test'); }),
}));

vi.mock('../../maker-host/codex-credential-switch', () => ({
  isCredentialModeSwitchBusyError: () => false,
}));
vi.mock('../../device-link/subscriptions', () => ({}));

vi.mock('electron', () => ({ app: {} }));
vi.mock('../../logger', () => {
  const log = { warn: vi.fn() };
  return { createLogger: () => log };
});
vi.mock('../../maker-host/override-settings-file', () => ({
  createOverrideSettingsFile: () => ({}),
}));
vi.mock('../../localDb/client/current', () => ({}));
vi.mock('../../localDb/ipc/recentWorkdirs', () => ({}));
vi.mock('../../git-context/sessionDirResolver', () => ({}));
vi.mock('../../worktree/WorktreeManager', () => ({
  createWorktree: vi.fn(),
  getForSession: vi.fn(),
  awaitBackgroundCheckout: vi.fn(),
}));
// Explicit Git output keeps the production parser and filesystem checks real.
// The real HEAD state matrix lives in orcaWorkerProject.git-integration.test.ts.
vi.mock('../../worktree/gitExec', () => ({
  gitExec: vi.fn(async () => { throw new Error('Unconfigured Git output in unit fixture'); }),
}));

const directory = mkdtempSync(path.join(os.tmpdir(), 'cindy-worker-head-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

// N07/N09, CI #12846: exercise probeWorkerProject's public result, not a copy of
// its parser. Unit tier: minimal porcelain-v2 output for each HEAD state; real
// Git transitions have a separate lifecycle so they cannot outlive a unit case
// and consume the filesystem-alias test's spy (the observed Windows failure).
describe('Worker project HEAD probe', () => {
  const sha = 'a'.repeat(40);
  beforeAll(() => mkdirSync(path.join(directory, '.git')));
  it.each([
    { oid: '(initial)', head: 'main', extra: '? file.txt\n', headState: 'unborn', branch: null, dirty: true },
    { oid: sha, head: 'main', extra: '', headState: 'branch', branch: 'main', dirty: false },
    { oid: sha, head: '(detached)', extra: '', headState: 'detached', branch: sha, dirty: false },
  ])('reports $headState and dirty=$dirty', async ({ oid, head, extra, ...expected }) => {
    vi.mocked(gitExec).mockResolvedValueOnce({
      stdout: [directory, path.join(directory, '.git'), path.join(directory, '.git')].join('\n') + '\n',
      stderr: '',
    }).mockResolvedValueOnce({
      stdout: `worktree ${directory}\0\0`, stderr: '',
    }).mockResolvedValueOnce({
      stdout: `# branch.oid ${oid}\n# branch.head ${head}\n${extra}`, stderr: '',
    });
    expect(await probeWorkerProject(directory)).toMatchObject({ exists: true, ...expected });
  });
});

// Unit: import the project extension parser used by both register.ts creation entries,
// plus the actual project read handlers; use real device-link identity.
// Both same-account control and local UI use the project parser; guests are still denied.
// One new local field must fail parsing before a caller can reach lifecycle creation.
// The existing makerSendToSessionOrdering guard protects lifecycle delegation in register.ts.
const projectChannels = ['maker:worker:project-context', 'maker:worker:project-label'];
const creationChannels = [MAKER_INVOKE.WORKER_CREATE, MAKER_INVOKE.SESSION_ENABLE_ORCA];
type Handler = (event: unknown, ...args: unknown[]) => Promise<unknown>;
function ipcHarness(ssh = false) {
  const lead = {
    id: 'lead',
    remoteHostId: ssh ? 'ssh-host' : null,
    workingDir: '/repo',
    workspaceKind: 'project',
    orcaRole: 'lead',
  };
  const worker = { ...lead, id: 'worker-session', orcaRole: 'worker' };
  const getSession = vi.fn(async (): Promise<typeof lead | undefined> => lead);
  const owner = { userId: 'owner' };
  const getOwner = vi.fn(() => owner);
  const info = {
    directory: '/repo',
    baseRepo: '/repo',
    branch: 'main',
    exists: true,
    dirty: false,
    isWorktree: false,
  };
  const readContext = vi.fn(async (_lead: unknown, _remote: boolean) => ({
    recordedDirectory: '/repo',
    inherited: info,
    selected: info,
    dialogue: false,
    projects: [],
  }));
  const probe = vi.fn(async (_directory: string, _details: boolean) => info);
  const remember = vi.fn(async () => {});
  const trustedRenderer = vi.fn();
  const adapters = createOrcaWorkerProjectHandlers({
    isDeviceLinkInvoke,
    assertTrustedAppRendererEvent: trustedRenderer,
    getOwner,
    getSession,
    readContext,
    probe,
    remember,
    getTeamByWorkerSession: async () => ({ leadSessionId: 'lead' }),
    log: { warn: vi.fn() },
  });
  const handlers = new Map<string, Handler>([
    [projectChannels[0]!, (event, id, directory) => adapters.context(event, id, directory)],
    [projectChannels[1]!, (event, id) => adapters.label(event, id)],
  ]);
  const sharedContext = { sharedTask: {} as NonNullable<DeviceLinkInvokeContext['sharedTask']> };
  const invoke = (channel: string, args: unknown[], remote = true, shared = false) => {
    const handler = handlers.get(channel)!;
    const call = () => handler({}, ...args);
    return remote
      ? runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel, ...(shared ? sharedContext : {}) }, call)
      : call();
  };
  const options = (
    fields: Record<string, unknown>,
    remote = true,
    channel: string = MAKER_INVOKE.WORKER_CREATE,
    shared = false,
  ) => {
    const call = () => adapters.options({}, 'lead', fields);
    return remote
      ? runDeviceLinkInvokeContext({ controllerDeviceId: 'controller', channel, ...(shared ? sharedContext : {}) }, call)
      : call();
  };
  return {
    invoke,
    options,
    getSession,
    getOwner,
    owner,
    readContext,
    probe,
    remember,
    trustedRenderer,
    lead,
    worker,
  };
}

// Released pre-project-picker clients: mobile formWireFields with default placement or an
// execution device + selected directory, and Desktop's executionDeviceId + workingDir.
// These are protocol samples, deliberately independent of current client serializers:
// breaking them would reject old clients or create their Worker in the wrong directory.
const legacyWireFields = {
  'mobile-default': { workerPermissionMode: 'auto' },
  'mobile-execution-dir': {
    model: 'chosen-model',
    effort: 'high',
    fast: false,
    providerId: 'provider',
    workerPermissionMode: 'auto',
    executionDeviceId: 'execution-pc',
    workingDir: '/remote/project',
  },
  'desktop-execution-dir': { executionDeviceId: ' execution-pc ', workingDir: ' /remote/project ' },
};
describe('Worker project IPC cross-device boundary', () => {
  it.each(
    creationChannels.flatMap((channel) =>
      ['worktree', 'projectPath', 'workingDir'].flatMap((field) =>
        (field === 'workingDir' ? [false] : [false, true]).map((execution) => ({
          channel,
          field,
          execution,
        })),
      ),
    ),
  )(
    'rejects shared guest $channel with project $field before creation (execution=$execution)',
    async ({ channel, field, execution }) => {
      const h = ipcHarness();
      const value = field === 'worktree' ? { sourceBranch: 'main' } : path.resolve('local-project');
      await expect(
        h.options(
          { [field]: value, ...(execution ? { executionDeviceId: 'execution-pc' } : {}) },
          true,
          channel,
          true,
        ),
      ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
      expect(h.getSession).not.toHaveBeenCalled();
      expect(h.readContext).not.toHaveBeenCalled();
      expect(h.probe).not.toHaveBeenCalled();
      expect(h.remember).not.toHaveBeenCalled();
    },
  );
  it.each(creationChannels.flatMap(channel => [false, true].map(remote => ({ channel, remote }))))(
    'rejects project options for an SSH Lead through $channel (remote=$remote)',
    async ({ channel, remote }) => {
      const h = ipcHarness(true);
      await expect(
        h.options({ worktree: { sourceBranch: 'main' } }, remote, channel),
      ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
      expect(h.remember).not.toHaveBeenCalled();
    },
  );

  // Parsing exposes only the extension fields and a deferred success callback. It must
  // not write history while validation/creation can still fail; register owns dispatch.
  it.each(creationChannels.flatMap(channel => [false, true].map(remote => ({ channel, remote }))))(
    'returns project fields and defers history until success through $channel (remote=$remote)',
    async ({ channel, remote }) => {
      const h = ipcHarness();
      const directory = path.resolve('selected-project');
      const worktree = { sourceBranch: 'feature' };
      const project = await h.options(
        { workingDir: directory, worktree, projectPath: directory },
        remote,
        channel,
      );
      expect(project.fields).toEqual({ workingDir: directory, worktree });
      expect(h.remember).not.toHaveBeenCalled();
      await project.remember();
      expect(h.remember).toHaveBeenCalledExactlyOnceWith(directory, 'owner');
    },
  );
  it.each([false, true])('reads the same project context (remote=%s)', async remote => {
    const h = ipcHarness();
    await expect(h.invoke(projectChannels[0]!, ['lead'], remote)).resolves.toMatchObject({ recordedDirectory: '/repo', projects: [] });
    expect(h.readContext).toHaveBeenCalledWith(h.lead, remote);
    expect(h.trustedRenderer).toHaveBeenCalledTimes(remote ? 0 : 1);
    const directory = path.resolve('selected-project');
    await expect(h.invoke(projectChannels[0]!, ['lead', directory], remote)).resolves.toMatchObject({ directory: '/repo', exists: true });
    expect(h.probe).toHaveBeenCalledWith(directory, true);
  });
  it('denies remote project labels and shared-guest context', async () => {
    const h = ipcHarness();
    await expect(h.invoke(projectChannels[1]!, ['worker-session'])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    await expect(h.invoke(projectChannels[0]!, ['lead'], true, true)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(h.getSession).not.toHaveBeenCalled();
    expect(h.readContext).not.toHaveBeenCalled();
  });
  it.each([false, true])('denies project context on an SSH or missing Lead (remote=%s)', async remote => {
    const ssh = ipcHarness(true);
    await expect(ssh.invoke(projectChannels[0]!, ['lead'], remote)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    const missing = ipcHarness();
    missing.getSession.mockResolvedValue(undefined);
    await expect(missing.invoke(projectChannels[0]!, ['lead'], remote)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(missing.options({ worktree: { sourceBranch: 'main' } }, remote)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(missing.readContext).not.toHaveBeenCalled();
  });
  it.each(creationChannels.flatMap(channel => [false, true].map(remote => ({ channel, remote }))))('validates explicit dialogue on $channel (remote=$remote)', async ({ channel, remote }) => {
    const h = ipcHarness();
    const result = await h.options({ workerDialogue: true }, remote, channel);
    expect(result.fields).toEqual({ workerDialogue: true });
    await result.remember();
    expect(h.remember).not.toHaveBeenCalled();
    for (const extra of [{ workingDir: path.resolve('project') }, { projectPath: path.resolve('project') },
      { worktree: { sourceBranch: 'main' } }, { executionDeviceId: 'elsewhere' }]) {
      await expect(h.options({ workerDialogue: true, ...extra }, remote, channel)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
    await expect(h.options({ workerDialogue: 'true' }, remote, channel)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });
  it('refuses dialogue requests from shared guests and SSH Leads', async () => {
    const shared = ipcHarness();
    await expect(shared.options({ workerDialogue: true }, true, MAKER_INVOKE.WORKER_CREATE, true)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const ssh = ipcHarness(true);
    await expect(ssh.options({ workerDialogue: true }, true)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  });
  it('rejects remote project fields combined with another execution computer', async () => {
    const h = ipcHarness();
    await expect(h.options({ executionDeviceId: 'elsewhere', projectPath: path.resolve('project') })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    await expect(h.options({ executionDeviceId: 'elsewhere', worktree: { sourceBranch: 'main' } })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(h.remember).not.toHaveBeenCalled();
  });
  it('rejects context after an owner change and does not remember projects for a replacement owner', async () => {
    const h = ipcHarness();
    const other = { userId: 'other' };
    h.getOwner.mockReturnValueOnce(h.owner).mockReturnValueOnce(h.owner).mockReturnValueOnce(other);
    await expect(h.invoke(projectChannels[0]!, ['lead'])).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    const project = await h.options({ projectPath: path.resolve('project') });
    h.getOwner.mockReturnValue(other);
    await project.remember();
    expect(h.remember).not.toHaveBeenCalled();
  });
  it('does not expose an independent dialogue workspace as a project badge', async () => {
    const h = ipcHarness();
    h.getSession.mockResolvedValueOnce({ ...h.worker, workspaceKind: 'dialogue', workingDir: '/dialogues/worker' });
    await expect(h.invoke(projectChannels[1]!, ['worker-session'], false)).resolves.toBeNull();
    expect(h.probe).not.toHaveBeenCalled();
  });
  it('rejects a local worker project label when its Lead is SSH', async () => {
    const h = ipcHarness(true);
    h.getSession.mockResolvedValueOnce({ ...h.worker, remoteHostId: null });
    await expect(h.invoke(projectChannels[1]!, ['worker-session'], false)).rejects.toMatchObject({
      code: 'INVALID_PARAMS',
    });
    expect(h.probe).not.toHaveBeenCalled();
  });
  it.each(
    creationChannels.flatMap((channel) =>
      ['mobile-default', 'mobile-execution-dir', 'desktop-execution-dir'].map((client) => ({
        channel,
        client,
      })),
    ),
  )(
    'adds no project fields or history for released $client through $channel',
    async ({ channel, client }) => {
      const h = ipcHarness();
      const fields = legacyWireFields[client as keyof typeof legacyWireFields];
      const project = await h.options(fields, true, channel);
      expect(project.fields).toEqual({});
      await project.remember();
      expect(h.trustedRenderer).not.toHaveBeenCalled();
      expect(h.getSession).not.toHaveBeenCalled();
      expect(h.remember).not.toHaveBeenCalled();
    },
  );
});

// Performance regression, unit: recent lists can contain hundreds of projects. Existing
// HEAD/creation tests do not limit list-time Git work or selection-time list reloads.
describe('Worker project read cost', () => {
  it('limits remote global recents to 50 while leaving local reads unchanged', async () => {
    const inherited = { directory: '/repo', baseRepo: null, branch: null, exists: true, dirty: false,
      isWorktree: false, commonDir: null, checkoutRoot: null, realDirectory: '/repo' };
    const workerRecent = ['/worker-recent'];
    const globalRecent = Array.from({ length: 70 }, (_, index) => `/recent-${index}`);
    const recentDirectories = vi.fn(async (limit?: number) => [...workerRecent, ...(limit === undefined ? globalRecent : globalRecent.slice(0, limit))]);
    const deps = { inherit: async () => inherited, recentDirectories, isDirectory: async () => true, realpath: async (dir: string) => dir };
    const lead = { id: 'lead', workingDir: '/repo' };
    const remote = await readWorkerProjectContext(lead, deps, true);
    const local = await readWorkerProjectContext(lead, deps);
    expect(recentDirectories.mock.calls).toEqual([[50], [undefined]]);
    expect(remote.projects.map(row => row.path)).toEqual(['/repo', ...workerRecent, ...globalRecent.slice(0, 50)]);
    expect(local.projects.map(row => row.path)).toEqual(['/repo', ...workerRecent, ...globalRecent]);
  });

  it('builds 100 recent rows with bounded stat work and no Git, retaining order and current-worktree deduplication', async () => {
    const inherited = {
      directory: '/repo/.cindy-worktrees/lead',
      baseRepo: '/repo',
      branch: 'feature',
      exists: true,
      dirty: false,
      isWorktree: true,
      checkoutRoot: '/repo/.cindy-worktrees/lead',
      commonDir: '/repo/.git',
      realDirectory: '/repo/.cindy-worktrees/lead',
    };
    const inherit = vi.fn(async () => inherited);
    const recent = Array.from({ length: 100 }, (_, index) => `/projects/project-${index}`);
    let active = 0;
    let peak = 0;
    const isDirectory = vi.fn(async (directory: string) => {
      active++;
      peak = Math.max(peak, active);
      await Promise.resolve();
      active--;
      return directory !== recent[99];
    });
    vi.mocked(gitExec).mockClear();
    const result = await readWorkerProjectContext(
      { id: 'lead', workingDir: inherited.directory },
      {
        inherit,
        // Worker history precedes global recents; normalized aliases must not add rows.
        recentDirectories: async () => [
          recent[42]!,
          '/repo/.',
          inherited.directory,
          ...recent,
          `${recent[42]}/.`,
        ],
        isDirectory,
        realpath: async (directory) => {
          active++;
          peak = Math.max(peak, active);
          await Promise.resolve();
          active--;
          return directory;
        },
      },
    );
    expect(inherit).toHaveBeenCalledTimes(1);
    expect(gitExec).not.toHaveBeenCalled();
    expect(isDirectory).toHaveBeenCalledTimes(101);
    expect(peak).toBeLessThanOrEqual(4);
    expect(result.projects.map((row) => row.path)).toEqual([
      '/repo',
      recent[42],
      ...recent.filter((value) => value !== recent[42]),
    ]);
    expect(result.projects.at(-1)).toMatchObject({ path: recent[99], missing: true });
    expect(result.selected).toBe(inherited);
  });

  it('switches a project with exactly one target probe and no list or Lead inheritance reload', async () => {
    const h = ipcHarness();
    const selected = {
      directory: '/other',
      baseRepo: '/other',
      branch: 'other',
      exists: true,
      dirty: true,
      isWorktree: false,
    };
    h.probe.mockResolvedValue(selected);
    await h.invoke(projectChannels[0]!, ['lead'], false);
    const initialReads = h.readContext.mock.calls.length;
    expect(await h.invoke(projectChannels[0]!, ['lead', '/other'], false)).toEqual(selected);
    expect(h.readContext).toHaveBeenCalledTimes(initialReads);
    expect(h.probe).toHaveBeenCalledExactlyOnceWith('/other', true);
  });
});

// P2 regression: lexical path normalization misses filesystem aliases (/var vs /private/var,
// or a user-created symlink). Real filesystem identities must merge rows without invoking Git
// or rewriting the selected path. Unit tier: tiny temp directories, no timers or Git processes.
describe('Worker project filesystem aliases', () => {
  const base = path.join(directory, 'alias-fixture');
  const linked = path.join(directory, 'linked-projects');
  const projectA = path.join(base, 'proj-a');
  const checkout = path.join(projectA, '.cindy-worktrees', 'worker');
  const projectB = path.join(base, 'proj-b');
  const projectC = path.join(base, 'proj-c');
  const aliasB = path.join(linked, 'proj-b');
  const missing = path.join(linked, 'missing');
  // The parent fixture's afterAll removes both the target and its link.
  beforeAll(() => {
    mkdirSync(checkout, { recursive: true });
    mkdirSync(projectB, { recursive: true });
    mkdirSync(projectC, { recursive: true });
    symlinkSync(base, linked, 'junction');
  });

  it('merges current checkout/base aliases and ordinary project aliases, preserving the first path and failed-realpath rows', async () => {
    const canonicalA = await realpath(projectA);
    const canonicalCheckout = await realpath(checkout);
    const inherited = {
      directory: canonicalCheckout,
      baseRepo: canonicalA,
      checkoutRoot: canonicalCheckout,
      realDirectory: canonicalCheckout,
      commonDir: path.join(canonicalA, '.git'),
      branch: 'feature',
      exists: true,
      dirty: false,
      isWorktree: true,
    };
    vi.mocked(gitExec).mockClear();
    const result = await readWorkerProjectContext(
      { id: 'lead', workingDir: canonicalCheckout, worktreePath: checkout },
      {
        inherit: async () => inherited,
        recentDirectories: async () => [
          path.join(linked, 'proj-a'),
          projectA,
          path.join(linked, 'proj-a/.cindy-worktrees/worker'),
          // Worker history can retain both spellings; the list must show one row.
          aliasB,
          projectB,
          missing,
          projectC,
        ],
        realpath,
        isDirectory: async (directory) => {
          try {
            return (await stat(directory)).isDirectory();
          } catch {
            return false;
          }
        },
      },
    );
    expect(result.projects.map((row) => row.path)).toEqual([canonicalA, aliasB, missing, projectC]);
    expect(result.projects[1]).toMatchObject({ path: aliasB, description: aliasB, missing: false });
    expect(result.projects[2]).toMatchObject({ path: missing, missing: true });
    expect(result.projects[3]).toMatchObject({ missing: false });
    expect(gitExec).not.toHaveBeenCalled();
  });
});

// Review P1: a subproject Worker must start beside its own rules, after checkout.
// Unit orchestration with real filesystem and controlled Git output: a deferred checkout is the
// smallest input exposing the race; root selections must keep asynchronous startup.
// A source-branch symlink outside the checkout must not redirect the validated cwd.
describe('Worker worktree subproject directory', () => {
  const fixture = mkdtempSync(path.join(os.tmpdir(), 'cindy-worker-subproject-'));
  const repo = path.join(fixture, 'repo');
  const alias = path.join(fixture, 'repo-alias');
  beforeAll(() => {
    mkdirSync(path.join(repo, 'apps', 'web'), { recursive: true });
    writeFileSync(path.join(repo, 'apps', 'web', 'AGENTS.md'), 'Subproject rules');
    mkdirSync(path.join(repo, '..web'));
    writeFileSync(path.join(repo, '..web', 'AGENTS.md'), 'Dot-prefixed subproject rules');
    symlinkSync(repo, alias, process.platform === 'win32' ? 'junction' : 'dir');
    mkdirSync(path.join(repo, '.git'));
    vi.mocked(gitExec).mockImplementation(async (args) => {
      if (args[0] === 'rev-parse') return {
        stdout: [repo, path.join(repo, '.git'), path.join(repo, '.git')].join('\n') + '\n', stderr: '',
      };
      if (args[0] === 'worktree') return { stdout: `worktree ${repo}\0\0`, stderr: '' };
      if (args[0] === 'status') return {
        stdout: `# branch.oid ${'a'.repeat(40)}\n# branch.head main\n`, stderr: '',
      };
      throw new Error(`Unexpected Git command: ${args[0]}`);
    });
  });
  afterAll(() => {
    vi.mocked(gitExec).mockReset();
    rmSync(fixture, { recursive: true, force: true });
  });

  it.each(['subproject', 'dot-prefixed', 'root', 'missing', 'external-symlink'] as const)(
    'keeps the correct startup directory for %s',
    async (scenario) => {
      const sessionId = `worker-${scenario}`;
      const target = path.join(fixture, sessionId);
      mkdirSync(target);
      vi.mocked(createWorktree).mockResolvedValueOnce({
        ok: true,
        meta: {
          sessionId,
          path: target,
          baseRepo: repo,
          name: sessionId,
          branch: `cindy/${sessionId}`,
          sourceBranch: 'main',
          createdAt: new Date(0).toISOString(),
        },
      });
      const relative = scenario === 'dot-prefixed' ? '..web' : path.join('apps', 'web');
      const subproject = path.join(target, relative);
      const present = scenario === 'subproject' || scenario === 'dot-prefixed';
      let finishCheckout!: () => void;
      const checkout = new Promise<void>((resolve) => {
        finishCheckout = resolve;
      });
      let signalCheckoutStarted!: () => void;
      const checkoutStarted = new Promise<void>((resolve) => { signalCheckoutStarted = resolve; });
      vi.mocked(awaitBackgroundCheckout).mockReset().mockImplementation(() => {
        signalCheckoutStarted();
        return checkout;
      });
      const source = scenario === 'root' ? alias : path.join(alias, relative);
      let settled = false;
      const result = createWorkerWorktree(sessionId, source, 'main').then((value) => {
        settled = true;
        return value;
      });
      try {
        if (scenario === 'root') {
          expect(await result).toBe(target);
          expect(awaitBackgroundCheckout).not.toHaveBeenCalled();
          return;
        }
        // Await the actual checkout boundary (or an early result/failure).
        await Promise.race([checkoutStarted, result]);
        expect(awaitBackgroundCheckout).toHaveBeenCalledWith(sessionId);
        expect(settled).toBe(false);
        if (present) {
          mkdirSync(subproject, { recursive: true });
          writeFileSync(path.join(subproject, 'AGENTS.md'), 'Checked out rules');
        }
        if (scenario === 'external-symlink') {
          const external = path.join(fixture, 'outside-checkout');
          mkdirSync(external);
          mkdirSync(path.dirname(subproject), { recursive: true });
          symlinkSync(external, subproject, process.platform === 'win32' ? 'junction' : 'dir');
        }
        finishCheckout();
        expect(await result).toBe(present ? subproject : target);
        if (scenario === 'missing' || scenario === 'external-symlink')
          expect(createLogger('test').warn).toHaveBeenCalledWith(
            'Worker subproject is unavailable within the new worktree; using its root',
            { sessionId },
          );
      } finally {
        // A failed assertion must not leave a task using the next case's mocks
        // or the fixture after afterAll removes it.
        finishCheckout();
        await result.catch(() => {});
      }
    },
  );
});

// PR2 unit: validate the tool's optional source before any worktree side effect.
// UI only supplied a revision; injected probe isolates HEAD states without new Git processes.
describe('Worker worktree source resolution', () => {
  const target = {directory: '/repo', exists: true, baseRepo: '/repo', branch: 'main',
    headState: 'branch' as const, dirty: false, isWorktree: false, commonDir: '/repo/.git', checkoutRoot: '/repo', realDirectory: '/repo'};
  it.each([
    {headState: 'branch' as const, branch: 'feature', source: undefined, expected: 'feature'},
    // #12391: omitting the source follows the attached local branch even when its name matches origin's default.
    {headState: 'branch' as const, branch: 'origin/main', source: undefined, expected: 'refs/heads/origin/main'},
    {headState: 'detached' as const, branch: 'a'.repeat(40), source: undefined, expected: 'a'.repeat(40)},
    {headState: 'branch' as const, branch: 'main', source: 'release', expected: 'release'},
    {headState: 'branch' as const, branch: 'origin/main', source: 'origin/main', expected: 'refs/remotes/origin/main'},
    {headState: 'unborn' as const, branch: null, source: 'main', expected: 'main'},
  ])('resolves $headState with source $source', async ({headState, branch, source, expected}) => {
    if (source !== undefined) vi.mocked(gitExec).mockResolvedValueOnce({stdout: 'a'.repeat(40) + '\n', stderr: ''});
    await expect(resolveWorkerWorktreeSource('/repo', source, async () => ({...target, headState, branch}))).resolves.toBe(expected);
    if (source !== undefined) expect(gitExec).toHaveBeenLastCalledWith(
      ['rev-parse', '--verify', '--quiet', '--end-of-options', `${expected}^{commit}`], '/repo', {timeoutMs: 5000});
  });
  it.each([
    {exists: false}, {baseRepo: null}, {headState: 'unborn' as const, branch: null}, {branch: null},
  ])('rejects an unavailable target %j', async changes => {
    await expect(resolveWorkerWorktreeSource('/repo', undefined, async () => ({...target, ...changes}))).rejects.toThrow();
  });
  // #6623 P2 (unit): explicit refs need commit verification, not a born current HEAD.
  // The probe-only cases did not reject an absent ref before creating a worktree.
  it('rejects an explicit reference with no commit, including an empty repository', async () => {
    vi.mocked(gitExec).mockRejectedValueOnce(new Error('revision not found'));
    await expect(resolveWorkerWorktreeSource('/repo', 'missing', async () => ({
      ...target, headState: 'unborn', branch: null,
    }))).rejects.toThrow(ORCA_WORKER_PROJECT_REJECTION_MESSAGES.sourceBranchMissing);
  });
  // Exercise the core's actual errors and the same IPC mapping that the Worker
  // creation handler uses. A change in the Main throw site must not silently
  // lose its renderer category, even if all UI mocks use the shared constants.
  it.each([
    { exists: false, category: 'directory' },
    { exists: true, category: 'branch' },
  ] as const)('classifies the actual worktree rejection as $category', async ({ exists, category }) => {
    if (exists) vi.mocked(gitExec).mockRejectedValueOnce(new Error('revision not found'));
    const failure = await resolveWorkerWorktreeSource('/repo', 'missing', async () => ({ ...target, exists }))
      .then(() => null, (error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    let ipcError: unknown;
    try {
      throwOrcaServiceFailure({ ok: false, errorCode: 'INVALID_PARAMS', message: (failure as Error).message });
    } catch (error) {
      ipcError = error;
    }
    expect(remoteWorkerProjectFailure(ipcError, { worktree: { sourceBranch: 'missing' } })).toBe(category);
  });
  it.each(['', ' ', '-bad', 'bad\nbranch', 'x'.repeat(1025)])('rejects malformed source before probing', async source => {
    const probe = vi.fn(async () => target);
    await expect(resolveWorkerWorktreeSource('/repo', source, probe)).rejects.toThrow('source_branch');
    expect(probe).not.toHaveBeenCalled();
  });
  // Defaults parity: previous source tests did not read repository preferences.
  // Real resolver, injected read/probe; invalid remembered refs must fall back, explicit refs must fail.
  // PR #7933 P2 (unit): a different subdirectory/checkout of the same repo must keep its HEAD.
  // Previously only identical directories bypassed the repository preference.
  it.each(['valid', 'local-origin-name', 'remote-default', 'missing', 'read-failed', 'same', 'same-subdir', 'same-worktree', 'same-main', 'explicit'])(
    'resolves remembered source: %s', async scenario => {
      const read = vi.fn(() => {
        if (scenario === 'read-failed') throw new Error('store unavailable');
        const sourceBranch = scenario === 'local-origin-name' ? 'origin/main'
          : scenario === 'remote-default' ? 'refs/remotes/origin/main' : 'release';
        return { baseRepo: '/repo', sourceBranch, revision: 1 };
      });
      const sameRepo = scenario.startsWith('same');
      const directory = scenario === 'same-subdir' ? '/repo/apps/api'
        : scenario === 'same-worktree' ? '/repo/.cindy-worktrees/other' : '/repo';
      const leadDirectory = scenario === 'same' ? directory
        : scenario === 'same-subdir' ? '/repo/apps/web'
        : scenario === 'same-worktree' ? '/repo'
        : scenario === 'same-main' ? '/repo/.cindy-worktrees/lead' : '/lead';
      const probe = async (dir: string) => ({ ...target, directory: dir,
        baseRepo: dir === '/lead' ? '/lead' : dir === leadDirectory ? '/repo/' : '/repo' });
      await vi.mocked(gitExec).withImplementation(async () => {
        if (scenario === 'missing') throw new Error('not found');
        return {stdout: 'abc', stderr: ''};
      }, async () => {
        const result = await resolveWorkerWorktreeSourceSelection(directory, scenario === 'explicit' ? 'picked' : undefined,
          probe, leadDirectory, read);
        // #12391: short local preferences need namespacing; the saved remote ref is already full.
        const expected = scenario === 'local-origin-name' ? 'refs/heads/origin/main'
          : scenario === 'remote-default' ? 'refs/remotes/origin/main'
          : scenario === 'valid' ? 'release' : scenario === 'explicit' ? 'picked' : 'main';
        expect(result.sourceBranch).toBe(expected);
        if (scenario === 'missing' || scenario === 'read-failed') expect(result.fallbackReason).toContain('current checkout');
        if (sameRepo || scenario === 'explicit') expect(read).not.toHaveBeenCalled();
        else expect(read).toHaveBeenCalledWith('/repo');
      });
    },
  );
  it('projects only metadata registered under the Worker session, not a directory spelling', () => {
    vi.mocked(getForSession).mockReturnValueOnce({path: '/checkout', branch: 'cindy/new', baseRepo: '/repo'} as never).mockReturnValueOnce(null);
    expect(getWorkerOwnedWorktree('owned')).toEqual({path: '/checkout', branch: 'cindy/new'});
    expect(getForSession).toHaveBeenLastCalledWith('owned');
    expect(getWorkerOwnedWorktree('inherited')).toBeUndefined();
  });
});
