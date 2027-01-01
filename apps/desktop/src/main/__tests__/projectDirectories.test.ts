import { promises as fsPromises } from 'node:fs';
import { mkdtemp, realpath, mkdir, rm, symlink, readFile, writeFile, rename } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { ClaudeCodeAgent, Maker, sanitizeClaudeProjectKey, type CreateSessionOptions, type Logger, type Session, type SessionMeta } from '@cindy/maker-core';
const sdk = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@anthropic-ai/claude-agent-sdk', () => ({ query: sdk.query, forkSession: vi.fn() }));
const h = vi.hoisted(() => ({
  root: '',
  owner: 'a',
  row: null as Record<string, unknown> | null,
  warn: vi.fn(),
  info: vi.fn(),
}));
vi.mock('../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner,
  getDataOwnerLifetime: () => h.owner === 'a' ? 0 : 1,
  ownerScopedUserDataPath: (file: string) => path.join(h.root, h.owner, file),
  getActiveDataOwnerPushStamp: () => ({ dataOwnerId: h.owner, ownerGeneration: 1 }),
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: h.info, warn: h.warn, debug() {}, error() {} }),
}));
vi.mock('../localDb/client/current.js', () => ({
  getDbClient: () => ({
    drizzle: {
      select: () => ({
        from: () => ({ where: () => ({ limit: async () => (h.row ? [h.row] : []) }) }),
      }),
    },
  }),
}));
import { scanAtResourceCatalog } from '../maker-ipc/atResourcesCore.js';
import { assertProjectRoot, captureProjectRoot } from '@cindy/maker-core/at-resources';
import {
  forgetProjectRoot,
  forgetProjectRootIdentity,
  hasStaleProjectRoot,
  readAtResourceRootIdentities,
  refreshProjectRoot,
  resolveAtResourceRoot,
  readProjectDirectories,
  recordProjectRoot,
  setProjectDirectories,
} from '../projectDirectoryStore';
import { configureProjectDirectoryProbe, validateProjectDirectories } from '../projectDirectoryValidation';
import { applyProjectDirectoriesForTurn, createTaskWritableDirsUpdater, prepareClaudeWorkerProjectDirectories } from '../projectDirectoryRuntime';
import { applyRemoteDirectoryGrantUpdate } from '../maker-ipc/remoteDirectoryGrantUpdate.js';
import { libraryExtraDirSlot } from '../maker-ipc/extraDirsValidator.js';
import {
  parseHostProjectAliasesSnapshot,
  resolveProjectDirectories,
} from '@cindy/maker-shared/project-alias-sync';
let main: string, reference: string, output: string;
beforeAll(async () => {
  h.root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cindy-project-directories-')));
  [main, reference, output] = ['repo', 'reference', 'output'].map((name) =>
    path.join(h.root, name),
  );
  await Promise.all([main, reference, output].map((dir) => mkdir(dir)));
});
afterAll(async () => {
  await rm(h.root, { recursive: true, force: true });
});
beforeEach(() => {
  h.owner = 'a';
  h.warn.mockClear();
  h.info.mockClear();
  h.row = {
    workspaceKind: 'project',
    source: 'desktop',
    projectDir: main,
    workingDir: main,
    remoteHostId: null,
    extraDirs: JSON.stringify([reference]),
    writableDirs: '[]',
  };
});
const capabilities = { extraDirs: { supported: true }, writableDirs: { supported: true } };

it('persists project scopes and isolates account changes, including an explicit empty override', async () => {
  await setProjectDirectories(`local:${main}`, [{ path: reference, access: 'read' }], () => {});
  await setProjectDirectories(`local:${output}`, [], () => {});
  expect(readProjectDirectories()[`local:${main}`]).toEqual([{ path: reference, access: 'read' }]);
  h.owner = 'b';
  expect(readProjectDirectories()).toEqual({});
  h.owner = 'a';
  expect(readProjectDirectories()[`local:${output}`]).toEqual([]);
  await expect(
    setProjectDirectories(`local:${main}`, [], () => {
      throw new Error('account changed');
    }),
  ).rejects.toThrow('account changed');
  expect(readProjectDirectories()[`local:${main}`]).toHaveLength(1);
});
it('rejects overlapping and symlink-equivalent directories before saving access', async () => {
  await expect(
    validateProjectDirectories(`local:${main}`, [
      { path: output, access: 'write' },
      { path: reference, access: 'read' },
    ]),
  ).resolves.toEqual([{ path: output, access: 'write' }, { path: reference, access: 'read' }]);
  await expect(
    validateProjectDirectories(`local:${main}`, [{ path: h.root, access: 'read' }]),
  ).rejects.toThrow('overlap');
  const alias = path.join(h.root, 'alias');
  await symlink(output, alias, process.platform === 'win32' ? 'junction' : 'dir');
  await expect(
    validateProjectDirectories(`local:${main}`, [
      { path: output, access: 'write' },
      { path: alias, access: 'read' },
    ]),
  ).rejects.toThrow('overlap');
  await expect(
    validateProjectDirectories(`local:${main}`, [
      { path: path.join(h.root, 'missing'), access: 'write' },
    ]),
  ).rejects.toThrow();
});
it('applies the owning project to a worktree on each turn and preserves legacy task-only grants', async () => {
  h.row = {
    workspaceKind: 'project',
    source: 'desktop',
    projectDir: main,
    workingDir: path.join(main, '.cindy-worktrees', 'one'),
    remoteHostId: null,
    extraDirs: JSON.stringify([reference]),
    writableDirs: '[]',
  };
  const observed = { read: [] as string[], write: [] as string[] };
  const session = {
    id: 'task',
    capabilities,
    setExtraDirs: async (dirs: string[]) => {
      observed.read = dirs;
    },
    setWritableDirs: async (dirs: string[]) => {
      observed.write = dirs;
    },
  } as unknown as Session;
  await setProjectDirectories(`local:${main}`, [{ path: output, access: 'write' }], () => {});
  expect(observed.write).toEqual([]);
  await applyProjectDirectoriesForTurn(session);
  expect(observed).toEqual({ read: [reference], write: [output] });
  await setProjectDirectories(`local:${main}`, [{ path: output, access: 'read' }], () => {});
  expect(observed.write).toEqual([output]);
  await applyProjectDirectoriesForTurn(session);
  expect(observed).toEqual({ read: [reference, output], write: [] });
  await setProjectDirectories(`local:${main}`, [], () => {});
  await applyProjectDirectoriesForTurn(session);
  expect(observed).toEqual({ read: [reference], write: [] });
  expect(h.row.extraDirs).toBe(JSON.stringify([reference]));
});

it('resumes a local Claude worker twice without forking on unchanged project access', async () => {
  const sdkSessionId = 'worker-history';
  h.row = { ...h.row, extraDirs: '[]', orcaRole: 'worker', sdkSessionId };
  await setProjectDirectories('local:' + main, [{ path: reference, access: 'read' }], () => {});
  const configDir = path.join(h.root, 'claude');
  const history = path.join(configDir, 'projects', sanitizeClaudeProjectKey(main));
  await mkdir(history, { recursive: true });
  await writeFile(path.join(history, sdkSessionId + '.jsonl'), '{"type":"summary"}\n');
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
  const inputs: string[] = [];
  sdk.query.mockImplementation(({ prompt, options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      for await (const input of prompt) {
        inputs.push(input.message.content);
        yield { type: 'system', subtype: 'init', session_id: options.sessionId ?? options.resume };
        yield { type: 'result', subtype: 'success', is_error: false, result: 'done', usage: {} };
      }
    },
  }));
  const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
  const agent = new ClaudeCodeAgent({
    logger, runtimeConfig: {}, binaryPath: process.execPath,
    auth: {
      getState: async () => ({ authenticated: true }), getAuthEnv: async () => ({}),
      logout: async () => {}, triggerLogin: async () => ({ authenticated: true }),
    },
  });
  const meta: SessionMeta = {
    id: 'worker', agentKind: 'claude-code', workDir: main, model: 'claude-sonnet-4-6',
    workspaceKind: 'project', projectDir: main, title: 'worker', createdAt: 1, updatedAt: 1, sdkSessionId,
  };
  const update = vi.fn(async (_id: string, patch: Partial<SessionMeta>) => Object.assign(meta, patch));
  const maker = new Maker({
    logger, agents: { 'claude-code': agent },
    storage: { get: async () => meta, update, list: vi.fn(), create: vi.fn(), delete: vi.fn(), compareAndClearSdkSessionId: vi.fn() },
    lifecycleHooks: {
      prepareStartOptions: prepareClaudeWorkerProjectDirectories,
      beforeTurn: (session, _signal, start) => applyProjectDirectoriesForTurn(session, start),
    },
  });
  const resume = () => maker.createSession({
    id: meta.id, agentKind: meta.agentKind, model: meta.model, workingDir: main, extraDirs: [],
    resumeSessionId: meta.sdkSessionId, vendorOptions: { orcaRole: 'worker' },
  });
  try {
    for (const prompt of ['first wake', 'second wake']) {
      const session = await resume();
      await session.send(prompt);
      await vi.waitFor(() => expect(session.isTurnRunning()).toBe(false));
      expect(session.sdkSessionId).toBe(sdkSessionId);
      await maker.closeSession(meta.id);
    }
    expect(sdk.query).toHaveBeenCalledTimes(2);
    for (const [{ options }] of sdk.query.mock.calls) {
      expect(options.resume).toBe(sdkSessionId);
      expect(options.additionalDirectories).toEqual([reference]);
      expect(options.forkSession).toBeUndefined();
      expect(options.sessionId).toBeUndefined();
    }
    expect(inputs).toEqual(['first wake', 'second wake']);
    expect(update.mock.calls.every(([, patch]) => !patch.sdkSessionId || patch.sdkSessionId === sdkSessionId)).toBe(true);
    expect(h.row.extraDirs).toBe('[]');

    const session = await resume();
    await setProjectDirectories('local:' + main, undefined, () => {});
    await session.send('after revocation');
    await vi.waitFor(() => expect(session.isTurnRunning()).toBe(false));
    expect(sdk.query).toHaveBeenCalledTimes(4);
    const rebuilt = sdk.query.mock.calls[3]![0].options;
    expect(rebuilt).toMatchObject({ resume: sdkSessionId, forkSession: true });
    expect(rebuilt.additionalDirectories).toBeUndefined();
    expect(inputs).toEqual(['first wake', 'second wake', 'after revocation']);
  } finally {
    await maker.closeSession(meta.id);
    vi.unstubAllEnvs();
    sdk.query.mockReset();
  }
});

it('resumes a regular local Claude session twice without forking on unchanged project access', async () => {
  const sdkSessionId = 'regular-history';
  h.row = { ...h.row, extraDirs: '[]', sdkSessionId };
  await setProjectDirectories('local:' + main, [{ path: reference, access: 'read' }], () => {});
  const configDir = path.join(h.root, 'claude-regular');
  const history = path.join(configDir, 'projects', sanitizeClaudeProjectKey(main));
  await mkdir(history, { recursive: true });
  await writeFile(path.join(history, sdkSessionId + '.jsonl'), '{"type":"summary"}\n');
  vi.stubEnv('CLAUDE_CONFIG_DIR', configDir);
  const inputs: string[] = [];
  sdk.query.mockImplementation(({ prompt, options }) => ({
    close() {},
    async *[Symbol.asyncIterator]() {
      for await (const input of prompt) {
        inputs.push(input.message.content);
        yield { type: 'system', subtype: 'init', session_id: options.sessionId ?? options.resume };
        yield { type: 'result', subtype: 'success', is_error: false, result: 'done', usage: {} };
      }
    },
  }));
  const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };
  const agent = new ClaudeCodeAgent({
    logger, runtimeConfig: {}, binaryPath: process.execPath,
    auth: {
      getState: async () => ({ authenticated: true }), getAuthEnv: async () => ({}),
      logout: async () => {}, triggerLogin: async () => ({ authenticated: true }),
    },
  });
  const meta: SessionMeta = {
    id: 'regular', agentKind: 'claude-code', workDir: main, model: 'claude-sonnet-4-6',
    workspaceKind: 'project', projectDir: main, title: 'regular', createdAt: 1, updatedAt: 1, sdkSessionId,
  };
  const update = vi.fn(async (_id: string, patch: Partial<SessionMeta>) => Object.assign(meta, patch));
  const maker = new Maker({
    logger, agents: { 'claude-code': agent },
    storage: { get: async () => meta, update, list: vi.fn(), create: vi.fn(), delete: vi.fn(), compareAndClearSdkSessionId: vi.fn() },
    lifecycleHooks: {
      prepareStartOptions: prepareClaudeWorkerProjectDirectories,
      beforeTurn: (session, _signal, start) => applyProjectDirectoriesForTurn(session, start),
    },
  });
  const resume = () => maker.createSession({
    id: meta.id, agentKind: meta.agentKind, model: meta.model, workingDir: main, extraDirs: [],
    resumeSessionId: meta.sdkSessionId,
  });
  try {
    for (const prompt of ['first wake', 'second wake']) {
      const session = await resume();
      await session.send(prompt);
      await vi.waitFor(() => expect(session.isTurnRunning()).toBe(false));
      expect(session.sdkSessionId).toBe(sdkSessionId);
      await maker.closeSession(meta.id);
    }
    expect(sdk.query).toHaveBeenCalledTimes(2);
    for (const [{ options }] of sdk.query.mock.calls) {
      expect(options.resume).toBe(sdkSessionId);
      expect(options.additionalDirectories).toEqual([reference]);
      expect(options.forkSession).toBeUndefined();
      expect(options.sessionId).toBeUndefined();
    }
    expect(inputs).toEqual(['first wake', 'second wake']);
    expect(update.mock.calls.every(([, patch]) => !patch.sdkSessionId || patch.sdkSessionId === sdkSessionId)).toBe(true);

    const live = await resume();
    await live.send('as regular');
    await vi.waitFor(() => expect(live.isTurnRunning()).toBe(false));
    h.row = { ...h.row, orcaRole: 'lead' };
    await live.setVendorOptions({ orcaRole: 'lead', orcaWorkflowId: 'team-1', orcaLeadSessionId: meta.id });
    await live.send('as lead');
    await vi.waitFor(() => expect(live.isTurnRunning()).toBe(false));
    h.row = { ...h.row, orcaRole: null };
    await live.setVendorOptions({ orcaRole: null, orcaWorkflowId: null, orcaLeadSessionId: null, initialWorker: null });
    await live.send('after team end');
    await vi.waitFor(() => expect(live.isTurnRunning()).toBe(false));
    expect(sdk.query).toHaveBeenCalledTimes(3);
    for (const [{ options }] of sdk.query.mock.calls) {
      expect(options.resume).toBe(sdkSessionId);
      expect(options.additionalDirectories).toEqual([reference]);
      expect(options.forkSession).toBeUndefined();
      expect(options.sessionId).toBeUndefined();
    }
    expect(inputs).toEqual(['first wake', 'second wake', 'as regular', 'as lead', 'after team end']);
  } finally {
    await maker.closeSession(meta.id);
    vi.unstubAllEnvs();
    sdk.query.mockReset();
  }
});

function workerStart(): CreateSessionOptions {
  h.row = { ...h.row, orcaRole: 'worker', sdkSessionId: 'worker-history' };
  return {
    agentKind: 'claude-code', workingDir: main, model: 'claude-sonnet-4-6',
    resumeSessionId: 'worker-history', vendorOptions: { orcaRole: 'worker' }, extraDirs: [reference],
  };
}

it('rechecks grants removed between worker startup and first input without promoting a read override', async () => {
  const start = workerStart();
  const key = 'local:' + main;
  await setProjectDirectories(key, [{ path: reference, access: 'write' }, { path: output, access: 'write' }], () => {});
  await prepareClaudeWorkerProjectDirectories('worker', start);
  expect(start).toMatchObject({ extraDirs: [reference], writableDirs: [output] });
  await setProjectDirectories(key, undefined, () => {});
  const session = { id: 'worker', workDir: main, capabilities, setExtraDirs: vi.fn(), setWritableDirs: vi.fn() };
  await applyProjectDirectoriesForTurn(session as unknown as Session, start);
  expect(session.setWritableDirs).toHaveBeenCalledWith([], undefined);
  expect(session.setExtraDirs).toHaveBeenCalledWith([reference], null, undefined);
  expect(h.row!.writableDirs).toBe('[]');
});

it('refuses redirected paths and a worker whose account changed before its first turn', async () => {
  const start = workerStart();
  const granted = await mkdtemp(path.join(h.root, 'worker-access-'));
  const moved = granted + '-moved';
  await setProjectDirectories('local:' + main, [{ path: granted, access: 'read' }], () => {});
  await prepareClaudeWorkerProjectDirectories('worker', start);
  const session = { id: 'worker', workDir: main, capabilities, setExtraDirs: vi.fn(), setWritableDirs: vi.fn() };
  await rename(granted, moved);
  await symlink(moved, granted, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await expect(applyProjectDirectoriesForTurn(session as unknown as Session, start)).rejects.toThrow('TARGET_CHANGED');
    const retry = workerStart();
    await expect(prepareClaudeWorkerProjectDirectories('worker', retry)).rejects.toThrow('TARGET_CHANGED');
    expect(retry.extraDirs).toEqual([reference]);
    h.owner = 'b';
    await expect(applyProjectDirectoriesForTurn(session as unknown as Session, start)).rejects.toThrow('account changed');
    expect(session.setExtraDirs).not.toHaveBeenCalled();
    expect(session.setWritableDirs).not.toHaveBeenCalled();
  } finally {
    await rm(granted, { recursive: true, force: true });
    await rm(moved, { recursive: true, force: true });
  }
});

it('revokes a pre-granted worker directory when it disappears before the first turn instead of blocking the turn', async () => {
  const start = workerStart();
  const granted = await mkdtemp(path.join(h.root, 'worker-missing-'));
  const moved = granted + '-moved';
  await setProjectDirectories('local:' + main, [{ path: granted, access: 'read' }], () => {});
  await prepareClaudeWorkerProjectDirectories('worker', start);
  expect(start.extraDirs).toEqual([reference, granted]);
  const session = { id: 'worker', workDir: main, capabilities, setExtraDirs: vi.fn(), setWritableDirs: vi.fn() };
  await rename(granted, moved);
  try {
    await expect(applyProjectDirectoriesForTurn(session as unknown as Session, start)).resolves.toBeUndefined();
    expect(session.setWritableDirs).toHaveBeenCalledWith([], undefined);
    expect(session.setExtraDirs).toHaveBeenCalledWith([reference], null, undefined);
    const retry = workerStart();
    await expect(prepareClaudeWorkerProjectDirectories('worker', retry)).resolves.toBeUndefined();
    expect(retry.extraDirs).toEqual([reference]);
  } finally {
    await rm(moved, { recursive: true, force: true });
  }
});

it('leaves task grants intact without defaults or when starting a different route', async () => {
  const key = 'local:' + main;
  await setProjectDirectories(key, undefined, () => {});
  const start = workerStart();
  await prepareClaudeWorkerProjectDirectories('worker', start);
  expect(start).toEqual(workerStart());
  await setProjectDirectories(key, [{ path: output, access: 'write' }], () => {});
  for (const change of [
    { extraDirs: [] }, { workingDir: output }, { agentKind: 'codex' },
    { remoteHostId: 'ssh' }, { agentDeviceId: 'other' }, { reviewMode: true }, { readOnlyTools: true },
    { resumeSessionId: undefined }, { resumeSessionId: 'different' }, { vendorOptions: { orcaRole: 'lead' } },
    { vendorOptions: { orcaRole: 'worker', forkSession: true } },
  ] satisfies Partial<CreateSessionOptions>[]) {
    const candidate = { ...start, ...change };
    await prepareClaudeWorkerProjectDirectories('worker', candidate);
    expect(candidate).toEqual({ ...start, ...change });
  }
});

it.each(['extraDirs', 'writableDirs'] as const)('keeps saved grants and prepares the turn when %s is unsupported', async (axis) => {
  const extraDirs = JSON.stringify([reference, libraryExtraDirSlot(reference)]);
  const writableDirs = JSON.stringify([output]);
  h.row = { ...h.row, extraDirs, writableDirs };
  await setProjectDirectories(`local:${main}`, [], () => {});
  const unsupportedSetter = vi.fn().mockRejectedValue(new Error(`Capability '${axis}' not supported`));
  const session = {
    id: 'task',
    capabilities: { ...capabilities, [axis]: { supported: false } },
    setExtraDirs: axis === 'extraDirs' ? unsupportedSetter : vi.fn(),
    setWritableDirs: axis === 'writableDirs' ? unsupportedSetter : vi.fn(),
  } as unknown as Session;

  await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
  expect(unsupportedSetter).not.toHaveBeenCalled();
  expect(h.row).toMatchObject({ extraDirs, writableDirs });
});

it('keeps the running project grant when adding or removing a task directory', async () => {
  h.row!.extraDirs = '[]';
  let live: string[] = [];
  const session = {
    id: 'task', capabilities, setExtraDirs: vi.fn(),
    setWritableDirs: async (dirs: string[]) => { live = dirs; },
  } as unknown as Session;
  const persist = vi.fn(async (patch: { writableDirs?: string[] }) => {
    h.row!.writableDirs = JSON.stringify(patch.writableDirs);
  });
  const update = (dirs: string[]) => applyRemoteDirectoryGrantUpdate('writableDirs', dirs, {
    setWritableDirs: createTaskWritableDirsUpdater(session), setExtraDirs: vi.fn(),
  }, {
    validate: async (valid) => ({ valid, rejected: [] }),
    readExtraDirs: async () => [],
    readWritableDirs: async () => JSON.parse(String(h.row!.writableDirs)),
    excludeConflicts: async (candidates) => [...candidates],
    persist,
    terminate: vi.fn(),
  });
  await setProjectDirectories(`local:${main}`, [{ path: output, access: 'write' }], () => {});
  await applyProjectDirectoriesForTurn(session);
  await update([reference]);
  expect(live).toEqual([output]);
  expect(h.row!.writableDirs).toBe(JSON.stringify([reference]));
  await applyProjectDirectoriesForTurn(session);
  expect(live).toEqual([reference, output]);
  persist.mockRejectedValueOnce(new Error('save failed'));
  await expect(update([])).rejects.toThrow('save failed');
  expect(live).toEqual([reference, output]);
  await update([]);
  expect(live).toEqual([output]);
  expect(h.row!.writableDirs).toBe('[]');
  await update([reference]);
  expect(live).toEqual([output]);
});

it('never promotes a pre-existing read-only task override through project defaults', async () => {
  const observed: string[][] = [];
  await setProjectDirectories(`local:${main}`, [{ path: reference, access: 'write' }], () => {});
  await applyProjectDirectoriesForTurn({
    id: 'task',
    capabilities,
    setExtraDirs: async () => {},
    setWritableDirs: async (dirs: string[]) => {
      observed.push(dirs);
    },
  } as unknown as Session);
  expect(observed).toEqual([[]]);
});
it.each(['task parent', 'project parent'] as const)('preserves independently granted roots when adding and removing a %s', async (order) => {
  const child = path.join(output, 'shared');
  await mkdir(child, { recursive: true });
  const [taskDir, projectDir] = order === 'task parent' ? [output, child] : [child, output];
  await setProjectDirectories(`local:${main}`, [{ path: projectDir, access: 'write' }], () => {});
  let live: string[] = [];
  const session = {
    id: 'task', capabilities, setExtraDirs: vi.fn(),
    setWritableDirs: async (dirs: string[]) => { live = dirs; },
  } as unknown as Session;
  await applyProjectDirectoriesForTurn(session);
  expect(live).toEqual([projectDir]);
  await createTaskWritableDirsUpdater(session)([taskDir]);
  expect(live).toEqual([projectDir]);
  h.row!.writableDirs = JSON.stringify([taskDir]);
  await applyProjectDirectoriesForTurn(session);
  const before = [...live];
  expect(before).toEqual(order === 'task parent' ? [taskDir, projectDir] : [projectDir]);
  const edit = createTaskWritableDirsUpdater(session);
  await edit([]);
  expect(live).toEqual([projectDir]);
  await edit([taskDir]);
  expect(live).toEqual(before);
  const readOnlySibling = path.join(output, 'read-only');
  await mkdir(readOnlySibling, { recursive: true });
  h.row!.extraDirs = JSON.stringify([readOnlySibling]);
  await applyProjectDirectoriesForTurn(session);
  expect(live).toEqual([child]);
  h.row!.extraDirs = '[]';
  await setProjectDirectories(`local:${main}`, [], () => {});
  await applyProjectDirectoriesForTurn(session);
  expect(live).toEqual([taskDir]);
});
it('old hosts remain compatible while malformed directory payloads cannot become write grants', () => {
  expect(
    resolveProjectDirectories(
      parseHostProjectAliasesSnapshot({ aliases: [], platform: 'linux' })!,
      `local:${main}`,
    ),
  ).toBeUndefined();
  const snapshot = parseHostProjectAliasesSnapshot({
    aliases: [],
    platform: 'linux',
    directories: {
      [`local:${main}`]: [{ path: output, access: 'write' }],
      'local:/bad': [{ path: 'relative', access: 'write' }],
    },
  });
  expect(resolveProjectDirectories(snapshot!, `local:${main}`)).toEqual([
    { path: output, access: 'write' },
  ]);
  expect(resolveProjectDirectories(snapshot!, 'local:/bad')).toBeUndefined();
});

it('labels only the saved project subset for the matching SSH host, including revocation', async () => {
  configureProjectDirectoryProbe(async (_host, path) => path);
  h.row = { ...h.row, projectDir: '/srv/project', workingDir: '/srv/project',
    remoteHostId: 'ssh-1', extraDirs: '["/controller/reference"]', writableDirs: '["/controller/output"]' };
  const key = 'remote:ssh-1:/srv/project';
  await setProjectDirectories(key, [{ path: '/srv/reference', access: 'read' }, { path: '/srv/output', access: 'write' }], () => {});
  const setExtraDirs = vi.fn(async () => {}), setWritableDirs = vi.fn(async () => {});
  const session = { id: 'ssh-task', capabilities, setExtraDirs, setWritableDirs } as unknown as Session;
  await applyProjectDirectoriesForTurn(session);
  expect(setExtraDirs).toHaveBeenLastCalledWith(expect.any(Array), null,
    { hostId: 'ssh-1', directories: ['/srv/reference'] });
  expect(setWritableDirs).toHaveBeenLastCalledWith(expect.any(Array),
    { hostId: 'ssh-1', directories: ['/srv/output'] });
  await setProjectDirectories(key, [], () => {});
  await applyProjectDirectoriesForTurn(session);
  expect(setExtraDirs).toHaveBeenLastCalledWith(expect.any(Array), null, { hostId: 'ssh-1', directories: [] });
  expect(setWritableDirs).toHaveBeenLastCalledWith(expect.any(Array), { hostId: 'ssh-1', directories: [] });
});

it('resolves SSH selections on their host and checks the saved physical path at each turn', async () => {
  const key = 'remote:build:/work/project';
  const targets: Record<string, string> = { '/links/art': '/data/art' };
  configureProjectDirectoryProbe(async (host, name) => {
    expect(host).toBe('build');
    return targets[name] ?? name;
  });
  const input = [{ path: '/links/art', access: 'write' as const }];
  await expect(validateProjectDirectories(key, input)).rejects.toThrow('/data/art');
  const saved = await validateProjectDirectories(key, input, true);
  expect(saved).toEqual([{ path: '/data/art', access: 'write' }]);
  targets['/work/project/child'] = '/data/other';
  await expect(validateProjectDirectories(key, [{ path: '/work/project/child', access: 'read' }], true)).rejects.toThrow('overlap');
  await setProjectDirectories(key, saved, () => {});
  h.row = { ...h.row, projectDir: '/work/project', workingDir: '/work/project', remoteHostId: 'build', extraDirs: null };
  const setWritableDirs = vi.fn();
  const session = { id: 'remote-task', capabilities, setWritableDirs, setExtraDirs: vi.fn() } as unknown as Session;
  targets['/links/art'] = '/data/other';
  await applyProjectDirectoriesForTurn(session);
  expect(setWritableDirs).toHaveBeenLastCalledWith(['/data/art'], { hostId: 'build', directories: ['/data/art'] });
  targets['/data/art'] = '/data/other';
  setWritableDirs.mockClear();
  await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('TARGET_CHANGED');
  expect(setWritableDirs).not.toHaveBeenCalled();
});

it('admits explicit owner registrations and their listed directories only', async () => {
  const registered = await captureProjectRoot(main);
  await recordProjectRoot(registered, () => {});
  await setProjectDirectories(`local:${main}`, [{ path: reference, access: 'read' }], () => {});
  const unregistered = path.join(h.root, 'other', path.basename(main));
  await mkdir(unregistered, { recursive: true });
  const entries = readAtResourceRootIdentities([main]);
  expect(entries.map(entry => entry.path)).toEqual([main, reference]);
  expect(entries.some(entry => entry.path === unregistered)).toBe(false);
  expect(readAtResourceRootIdentities([path.join(main, '.worktrees', 'task')])).toEqual([]);
  expect(readAtResourceRootIdentities([])).toEqual([]);
  h.owner = 'b';
  expect(readAtResourceRootIdentities([main])).toEqual([]);
});

it('preserves the original identity when another directory is granted', async () => {
  const parent = await mkdtemp(path.join(h.root, 'retained-parent-'));
  const retained = path.join(parent, 'retained');
  await mkdir(retained, { recursive: true });
  const key = 'local:' + main;
  const first = { path: retained, access: 'read' as const };
  await setProjectDirectories(key, [first], () => {});
  const before = readAtResourceRootIdentities([main]).find(item => item.path === retained)!;
  await rename(parent, parent + '-old');
  await mkdir(parent);
  await rename(path.join(parent + '-old', 'retained'), retained);
  await setProjectDirectories(key, [first, { path: output, access: 'write' }], () => {});
  const after = readAtResourceRootIdentities([main]).find(item => item.path === retained)!;
  expect(after).toEqual(before);
  await expect(assertProjectRoot(after)).rejects.toThrow();
});

it('migrates only the requested physical legacy directory and preserves its first identity', async () => {
  h.owner = path.basename(await mkdtemp(path.join(h.root, 'legacy-')));
  const key = 'local:' + main;
  const alias = path.join(h.root, h.owner, 'legacy-alias');
  await symlink(reference, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const file = path.join(h.root, h.owner, 'project-directories.json');
  await writeFile(file, JSON.stringify({ directories: { [key]: [reference, alias].map(path => ({ path, access: 'read' })) } }));
  const scan = (workingDir: string) => scanAtResourceCatalog('pi', { workingDir }, (requested, check) =>
    resolveAtResourceRoot([main], requested, check), () => {});
  await writeFile(path.join(main, 'legacy.txt'), '');
  expect((await scan(main)).items.map(item => item.name)).toContain('legacy.txt');
  expect((await scan(reference)).success).toBe(true);
  const before = await readFile(file, 'utf8');
  expect((await scan(alias))).toMatchObject({ success: false, error: expect.stringContaining('physical directory') });
  expect((await scan(main)).success).toBe(true);
  expect(await readFile(file, 'utf8')).toBe(before);
});

it('rolls back only the root identity introduced by a failed registration', async () => {
  await forgetProjectRoot(main, () => {});
  await setProjectDirectories(`local:${main}`, [{ path: reference, access: 'read' }], () => {});
  const identity = await captureProjectRoot(main);
  expect(await recordProjectRoot(identity, () => {})).toBe(true);
  expect(readAtResourceRootIdentities([main]).filter(root => root.path === main)).toHaveLength(1);
  await forgetProjectRootIdentity(main, () => {});
  expect(readAtResourceRootIdentities([main]).filter(root => root.path === main)).toHaveLength(0);
  expect(readProjectDirectories()[`local:${main}`]).toEqual([{ path: reference, access: 'read' }]);
  expect(await recordProjectRoot(identity, () => {})).toBe(true);
  expect(await recordProjectRoot(identity, () => {})).toBe(false);
  await forgetProjectRoot(main, () => {});
  expect(readProjectDirectories()[`local:${main}`]).toBeUndefined();
});

it.skipIf(process.platform !== 'darwin')(
  'self-heals legacy persisted macOS roots and attachments across reboot device drift while rejecting replaced ancestors',
  async () => {
    h.owner = path.basename(await mkdtemp(path.join(h.root, 'darwin-drift-')));
    const project = path.join(h.root, h.owner, 'project');
    const attached = path.join(h.root, h.owner, 'attached');
    await Promise.all([mkdir(project), mkdir(attached)]);
    const key = 'local:' + project;
    const shiftAncestors = (ancestors: readonly string[], delta: bigint) =>
      ancestors.map((entry) => {
        const [dev, ino] = entry.split(':');
        return `${BigInt(dev!) + delta}:${ino!}`;
      });
    const projectIdentity = await captureProjectRoot(project);
    const attachedIdentity = await captureProjectRoot(attached);
    const file = path.join(h.root, h.owner, 'project-directories.json');
    await writeFile(file, JSON.stringify({
      directories: { [key]: [{ path: attached, access: 'read' }] },
      roots: {
        [project]: { ...projectIdentity, ancestors: shiftAncestors(projectIdentity.ancestors, 29n) },
      },
      directoryIdentities: {
        [key]: [{ ...attachedIdentity, ancestors: shiftAncestors(attachedIdentity.ancestors, 29n) }],
      },
    }));
    await writeFile(path.join(project, 'reboot-main.txt'), 'ok');
    await writeFile(path.join(attached, 'reboot-ref.txt'), 'ok');

    const scan = (workingDir: string) => scanAtResourceCatalog('pi', { workingDir }, (requested, check) =>
      resolveAtResourceRoot([project], requested, check), () => {});

    const mainScan = await scan(project);
    expect(mainScan.success).toBe(true);
    expect(mainScan.items.map(item => item.name)).toContain('reboot-main.txt');

    const refScan = await scan(attached);
    expect(refScan.success).toBe(true);
    expect(refScan.items.map(item => item.name)).toContain('reboot-ref.txt');

    expect(await hasStaleProjectRoot(project)).toBe(false);

    const splitMain = {
      ...projectIdentity,
      ancestors: projectIdentity.ancestors.map((entry, index) => {
        const [dev, ino] = entry.split(':');
        const delta = index === projectIdentity.ancestors.length - 1 ? 88n : 29n;
        return `${BigInt(dev!) + delta}:${ino!}`;
      }),
    };
    await writeFile(file, JSON.stringify({
      directories: { [key]: [{ path: attached, access: 'read' }] },
      roots: { [project]: splitMain },
      directoryIdentities: { [key]: [attachedIdentity] },
    }));
    expect((await scan(project)).success).toBe(false);
    expect(await hasStaleProjectRoot(project)).toBe(true);

    const previous = await refreshProjectRoot(projectIdentity, () => {});
    expect(previous).toEqual(splitMain);
    expect(await hasStaleProjectRoot(project)).toBe(false);
    expect((await scan(project)).success).toBe(true);
  },
);

it('skips missing additional project directories on turn while granting valid ones and logging a deduplicated warning', async () => {
  const missingDir = await mkdtemp(path.join(h.root, 'missing-dir-'));
  const movedDir = `${missingDir}-moved`;
  h.row = { ...h.row, extraDirs: '[]', writableDirs: '[]' };
  await setProjectDirectories(
    `local:${main}`,
    [
      { path: reference, access: 'read' },
      { path: missingDir, access: 'write' },
    ],
    () => {},
  );
  await rename(missingDir, movedDir);
  const observed = { read: [] as string[], write: [] as string[] };
  const session = {
    id: 'turn-missing-one',
    capabilities,
    setExtraDirs: async (dirs: string[]) => {
      observed.read = dirs;
    },
    setWritableDirs: async (dirs: string[]) => {
      observed.write = dirs;
    },
  } as unknown as Session;

  try {
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [reference], write: [] });
    expect(h.warn).toHaveBeenCalledTimes(1);
    expect(h.warn).toHaveBeenLastCalledWith(
      'Skipping missing project directories for session turn',
      expect.objectContaining({
        sessionId: 'turn-missing-one',
        remote: false,
        skippedCount: 1,
        skipped: [expect.objectContaining({ access: 'write', code: 'ENOENT' })],
      }),
    );

    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(h.warn).toHaveBeenCalledTimes(1);

    await rename(movedDir, missingDir);
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [reference], write: [missingDir] });
    expect(h.info).toHaveBeenCalledWith('Previously missing project directories restored for session turn', {
      sessionId: 'turn-missing-one',
      remote: false,
    });
  } finally {
    await rm(missingDir, { recursive: true, force: true });
    await rm(movedDir, { recursive: true, force: true });
  }
});

it('skips additional directories whose ancestor became a regular file (ENOTDIR) during turn', async () => {
  const parentDir = await mkdtemp(path.join(h.root, 'enotdir-parent-'));
  const nestedDir = path.join(parentDir, 'nested');
  await mkdir(nestedDir);
  h.row = { ...h.row, extraDirs: '[]', writableDirs: '[]' };
  await setProjectDirectories(
    `local:${main}`,
    [
      { path: reference, access: 'read' },
      { path: nestedDir, access: 'read' },
    ],
    () => {},
  );
  await rm(parentDir, { recursive: true, force: true });
  await writeFile(parentDir, 'regular-file');
  const observed = { read: [] as string[], write: [] as string[] };
  const session = {
    id: 'turn-enotdir',
    capabilities,
    setExtraDirs: async (dirs: string[]) => {
      observed.read = dirs;
    },
    setWritableDirs: async (dirs: string[]) => {
      observed.write = dirs;
    },
  } as unknown as Session;

  try {
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [reference], write: [] });
    expect(h.warn).toHaveBeenCalledWith(
      'Skipping missing project directories for session turn',
      expect.objectContaining({
        sessionId: 'turn-enotdir',
        skippedCount: 1,
        skipped: [expect.objectContaining({ access: 'read', code: expect.stringMatching(/^E(?:NOENT|NOTDIR)$/) })],
      }),
    );
  } finally {
    await rm(parentDir, { recursive: true, force: true });
  }
});

it('allows sending when the sole additional directory is missing and still blocks conflicting legacy writes', async () => {
  const parent = await mkdtemp(path.join(h.root, 'legacy-parent-'));
  const child = path.join(parent, 'readonly-child');
  await mkdir(child);
  h.row = {
    ...h.row,
    extraDirs: JSON.stringify([reference]),
    writableDirs: JSON.stringify([parent]),
  };
  await setProjectDirectories(`local:${main}`, [{ path: child, access: 'read' }], () => {});
  await rm(child, { recursive: true, force: true });
  const observed = { read: [] as string[], write: [] as string[] };
  const session = {
    id: 'turn-sole-missing',
    capabilities,
    setExtraDirs: async (dirs: string[]) => {
      observed.read = dirs;
    },
    setWritableDirs: async (dirs: string[]) => {
      observed.write = dirs;
    },
  } as unknown as Session;

  try {
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [reference], write: [] });

    const replay = await applyRemoteDirectoryGrantUpdate(
      'writableDirs',
      [parent],
      { setWritableDirs: createTaskWritableDirsUpdater(session), setExtraDirs: vi.fn() },
      {
        validate: async (valid) => ({ valid, rejected: [] }),
        readExtraDirs: async () => JSON.parse(String(h.row!.extraDirs)),
        readWritableDirs: async () => JSON.parse(String(h.row!.writableDirs)),
        excludeConflicts: async (candidates) => [...candidates],
        persist: vi.fn(),
        terminate: vi.fn(),
      },
    );
    expect(replay.changed).toBe(false);
    expect(observed.write).toEqual([]);

    await setProjectDirectories(`local:${main}`, [], () => {});
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [reference], write: [parent] });

    h.row = { ...h.row, extraDirs: JSON.stringify([reference]), writableDirs: '[]' };
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [reference], write: [] });
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

it('rejects a saved directory replaced by a symlink pointing beneath a regular file', async () => {
  const replaced = await mkdtemp(path.join(h.root, 'symlink-enotdir-'));
  const blockerFile = path.join(h.root, 'symlink-enotdir-file');
  await writeFile(blockerFile, 'regular-file');
  await setProjectDirectories(`local:${main}`, [{ path: replaced, access: 'read' }], () => {});
  await rm(replaced, { recursive: true, force: true });
  await symlink(
    path.join(blockerFile, 'child'),
    replaced,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  h.row = { ...h.row, projectDir: main, workingDir: main, extraDirs: '[]', writableDirs: '[]' };
  const session = {
    id: 'symlink-enotdir-session',
    capabilities,
    setExtraDirs: vi.fn(),
    setWritableDirs: vi.fn(),
  } as unknown as Session;

  try {
    await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('TARGET_CHANGED');
    expect(session.setExtraDirs).not.toHaveBeenCalled();
    expect(session.setWritableDirs).not.toHaveBeenCalled();
  } finally {
    await rm(replaced, { recursive: true, force: true });
    await rm(blockerFile, { recursive: true, force: true });
  }
});

it('drops dangling legacy writable aliases when a read-only project default is skipped', async () => {
  const readonlyDir = await mkdtemp(path.join(h.root, 'readonly-target-'));
  const unrelatedWritable = await mkdtemp(path.join(h.root, 'unrelated-writable-'));
  const writableAlias = path.join(h.root, 'writable-alias');
  await symlink(readonlyDir, writableAlias, process.platform === 'win32' ? 'junction' : 'dir');
  h.row = {
    ...h.row,
    extraDirs: '[]',
    writableDirs: JSON.stringify([writableAlias, unrelatedWritable]),
  };
  await setProjectDirectories(`local:${main}`, [{ path: readonlyDir, access: 'read' }], () => {});
  await rm(readonlyDir, { recursive: true, force: true });

  const observed = { read: [] as string[], write: [] as string[] };
  const session = {
    id: 'dangling-writable-alias',
    capabilities,
    setExtraDirs: async (dirs: string[]) => {
      observed.read = dirs;
    },
    setWritableDirs: async (dirs: string[]) => {
      observed.write = dirs;
    },
  } as unknown as Session;

  try {
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [], write: [unrelatedWritable] });
    expect(h.warn).not.toHaveBeenCalledWith(
      'Dropping unresolvable legacy writable directories for session turn',
      expect.anything(),
    );

    const start: CreateSessionOptions = {
      ...workerStart(),
      extraDirs: [],
      writableDirs: [writableAlias, unrelatedWritable],
    };
    await expect(prepareClaudeWorkerProjectDirectories('worker', start)).resolves.toBeUndefined();
    expect(start.writableDirs).toEqual([unrelatedWritable]);
  } finally {
    await rm(writableAlias, { recursive: true, force: true });
    await rm(readonlyDir, { recursive: true, force: true });
    await rm(unrelatedWritable, { recursive: true, force: true });
  }
});

it('logs a sanitized throttled diagnostic when a legacy writable root fails realpath with a non-missing error', async () => {
  const readonlyDir = await mkdtemp(path.join(h.root, 'readonly-diag-'));
  const inaccessibleWritable = await mkdtemp(path.join(h.root, 'inaccessible-writable-'));
  const unrelatedWritable = await mkdtemp(path.join(h.root, 'unrelated-diag-writable-'));
  h.row = {
    ...h.row,
    extraDirs: '[]',
    writableDirs: JSON.stringify([inaccessibleWritable, unrelatedWritable]),
  };
  await setProjectDirectories(`local:${main}`, [{ path: readonlyDir, access: 'read' }], () => {});
  await rm(readonlyDir, { recursive: true, force: true });

  const observed = { read: [] as string[], write: [] as string[] };
  const session = {
    id: 'legacy-write-diagnostic',
    capabilities,
    setExtraDirs: async (dirs: string[]) => {
      observed.read = dirs;
    },
    setWritableDirs: async (dirs: string[]) => {
      observed.write = dirs;
    },
  } as unknown as Session;

  const originalRealpath = fsPromises.realpath.bind(fsPromises);
  let failCode: string | null = 'EACCES';
  const spy = vi.spyOn(fsPromises, 'realpath').mockImplementation((async (
    target: Parameters<typeof fsPromises.realpath>[0],
    options?: Parameters<typeof fsPromises.realpath>[1],
  ) => {
    if (failCode && String(target) === inaccessibleWritable) {
      throw Object.assign(new Error('sensitive error text for /secret/raw/path'), { code: failCode });
    }
    return originalRealpath(target, options as undefined);
  }) as typeof fsPromises.realpath);

  try {
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [], write: [unrelatedWritable] });
    const dropWarnings = h.warn.mock.calls.filter(
      ([msg]) => msg === 'Dropping unresolvable legacy writable directories for session turn',
    );
    expect(dropWarnings).toHaveLength(1);
    expect(dropWarnings[0]?.[1]).toEqual({
      sessionId: 'legacy-write-diagnostic',
      droppedCount: 1,
      codes: ['EACCES'],
    });
    expect(JSON.stringify(dropWarnings[0])).not.toContain(inaccessibleWritable);
    expect(JSON.stringify(dropWarnings[0])).not.toContain('sensitive error text');

    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(
      h.warn.mock.calls.filter(
        ([msg]) => msg === 'Dropping unresolvable legacy writable directories for session turn',
      ),
    ).toHaveLength(1);

    failCode = 'EIO';
    const start: CreateSessionOptions = {
      ...workerStart(),
      extraDirs: [],
      writableDirs: [inaccessibleWritable, unrelatedWritable],
    };
    await expect(prepareClaudeWorkerProjectDirectories('worker', start)).resolves.toBeUndefined();
    expect(start.writableDirs).toEqual([unrelatedWritable]);
    expect(h.warn).toHaveBeenCalledWith(
      'Dropping unresolvable legacy writable directories for session startup',
      {
        sessionId: 'worker',
        droppedCount: 1,
        codes: ['EIO'],
      },
    );

    failCode = null;
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    expect(observed).toEqual({ read: [], write: [inaccessibleWritable, unrelatedWritable] });
    expect(h.info).toHaveBeenCalledWith(
      'Previously unresolvable legacy writable directories recovered for session turn',
      { sessionId: 'legacy-write-diagnostic' },
    );
  } finally {
    spy.mockRestore();
    await rm(readonlyDir, { recursive: true, force: true });
    await rm(inaccessibleWritable, { recursive: true, force: true });
    await rm(unrelatedWritable, { recursive: true, force: true });
  }
});

it('keeps dropped legacy writable root warning suppression order-independent across completion orders', async () => {
  const readonlyDir = await mkdtemp(path.join(h.root, 'readonly-order-'));
  const firstFail = await mkdtemp(path.join(h.root, 'inaccessible-a-'));
  const secondFail = await mkdtemp(path.join(h.root, 'inaccessible-b-'));
  h.row = {
    ...h.row,
    extraDirs: '[]',
    writableDirs: JSON.stringify([firstFail, secondFail]),
  };
  await setProjectDirectories(`local:${main}`, [{ path: readonlyDir, access: 'read' }], () => {});
  await rm(readonlyDir, { recursive: true, force: true });

  const session = {
    id: 'legacy-write-order',
    capabilities,
    setExtraDirs: vi.fn(async () => {}),
    setWritableDirs: vi.fn(async () => {}),
  } as unknown as Session;

  const originalRealpath = fsPromises.realpath.bind(fsPromises);
  let delayedTarget = secondFail;
  let releaseDelayed: (() => void) | null = null;
  let gate: Promise<void> = Promise.resolve();
  const armGate = (target: string) => {
    delayedTarget = target;
    gate = new Promise<void>((resolve) => {
      releaseDelayed = resolve;
    });
  };

  const spy = vi.spyOn(fsPromises, 'realpath').mockImplementation((async (
    target: Parameters<typeof fsPromises.realpath>[0],
    options?: Parameters<typeof fsPromises.realpath>[1],
  ) => {
    const key = String(target);
    if (key === firstFail || key === secondFail) {
      if (key === delayedTarget) {
        await gate;
      } else {
        queueMicrotask(() => releaseDelayed?.());
      }
      throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
    }
    return originalRealpath(target, options as undefined);
  }) as typeof fsPromises.realpath);

  try {
    armGate(secondFail);
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
    armGate(firstFail);
    await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();

    const dropWarnings = h.warn.mock.calls.filter(
      ([msg]) => msg === 'Dropping unresolvable legacy writable directories for session turn',
    );
    expect(dropWarnings).toHaveLength(1);
    expect(dropWarnings[0]?.[1]).toEqual({
      sessionId: 'legacy-write-order',
      droppedCount: 2,
      codes: ['EACCES'],
    });
  } finally {
    spy.mockRestore();
    await rm(readonlyDir, { recursive: true, force: true });
    await rm(firstFail, { recursive: true, force: true });
    await rm(secondFail, { recursive: true, force: true });
  }
});

it('rejects a missing saved directory when an ancestor was replaced by a symlink', async () => {
  const ancestorDir = await mkdtemp(path.join(h.root, 'redirected-ancestor-'));
  const childDir = path.join(ancestorDir, 'child');
  const otherDir = await mkdtemp(path.join(h.root, 'redirected-other-'));
  const nonexistentTarget = path.join(h.root, 'redirected-nonexistent-target');
  await mkdir(childDir);
  await setProjectDirectories(`local:${main}`, [{ path: childDir, access: 'read' }], () => {});
  await rm(ancestorDir, { recursive: true, force: true });
  await symlink(
    nonexistentTarget,
    ancestorDir,
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  h.row = { ...h.row, projectDir: main, workingDir: main, extraDirs: '[]', writableDirs: '[]' };
  const session = {
    id: 'redirected-ancestor-session',
    capabilities,
    setExtraDirs: vi.fn(),
    setWritableDirs: vi.fn(),
  } as unknown as Session;

  try {
    await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('TARGET_CHANGED');
    expect(session.setExtraDirs).not.toHaveBeenCalled();
    expect(session.setWritableDirs).not.toHaveBeenCalled();

    await rm(ancestorDir, { recursive: true, force: true });
    await symlink(otherDir, ancestorDir, process.platform === 'win32' ? 'junction' : 'dir');
    await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('TARGET_CHANGED');
    expect(session.setExtraDirs).not.toHaveBeenCalled();
    expect(session.setWritableDirs).not.toHaveBeenCalled();
  } finally {
    await rm(ancestorDir, { recursive: true, force: true });
    await rm(otherDir, { recursive: true, force: true });
  }
});

it('still rejects missing project root, symlink redirection, dangling symlinks, non-directory files, overlapping paths, and strict save validation', async () => {
  const savedMissing = await mkdtemp(path.join(h.root, 'strict-missing-'));
  await rm(savedMissing, { recursive: true, force: true });
  await expect(
    validateProjectDirectories(`local:${main}`, [
      { path: reference, access: 'read' },
      { path: savedMissing, access: 'write' },
    ]),
  ).rejects.toThrow();

  const tempMain = await mkdtemp(path.join(h.root, 'missing-root-'));
  await setProjectDirectories(`local:${tempMain}`, [{ path: reference, access: 'read' }], () => {});
  await rm(tempMain, { recursive: true, force: true });
  h.row = { ...h.row, projectDir: tempMain, workingDir: tempMain, extraDirs: '[]', writableDirs: '[]' };
  const session = {
    id: 'security-boundaries',
    capabilities,
    setExtraDirs: vi.fn(),
    setWritableDirs: vi.fn(),
  } as unknown as Session;
  await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow();
  expect(session.setExtraDirs).not.toHaveBeenCalled();

  h.row = { ...h.row, projectDir: main, workingDir: main, extraDirs: '[]', writableDirs: '[]' };
  const replaced = await mkdtemp(path.join(h.root, 'symlink-replaced-'));
  const redirected = await mkdtemp(path.join(h.root, 'symlink-target-'));
  await setProjectDirectories(`local:${main}`, [{ path: replaced, access: 'read' }], () => {});
  await rm(replaced, { recursive: true, force: true });
  await symlink(redirected, replaced, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('TARGET_CHANGED');
    expect(session.setExtraDirs).not.toHaveBeenCalled();

    await rm(redirected, { recursive: true, force: true });
    await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('TARGET_CHANGED');
    expect(session.setExtraDirs).not.toHaveBeenCalled();
  } finally {
    await rm(replaced, { recursive: true, force: true });
    await rm(redirected, { recursive: true, force: true });
  }

  const fileReplacement = await mkdtemp(path.join(h.root, 'file-replaced-'));
  await setProjectDirectories(`local:${main}`, [{ path: fileReplacement, access: 'read' }], () => {});
  await rm(fileReplacement, { recursive: true, force: true });
  await writeFile(fileReplacement, 'not-a-dir');
  try {
    await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('Not a directory');
    expect(session.setExtraDirs).not.toHaveBeenCalled();
  } finally {
    await rm(fileReplacement, { recursive: true, force: true });
  }

  const file = path.join(h.root, h.owner, 'project-directories.json');
  await writeFile(
    file,
    JSON.stringify({
      directories: {
        [`local:${main}`]: [{ path: path.join(main, 'missing-child'), access: 'read' }],
      },
    }),
  );
  await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('overlap');
  expect(session.setExtraDirs).not.toHaveBeenCalled();
});

it('skips missing remote SSH additional directories on turn while rejecting remote files and missing roots', async () => {
  const key = 'remote:ssh-missing:/srv/project';
  const state: Record<string, string | Error> = {
    '/srv/project': '/srv/project',
    '/srv/reference': '/srv/reference',
    '/srv/gone': Object.assign(new Error('Remote working directory is unavailable'), { code: 'ENOENT' }),
  };
  configureProjectDirectoryProbe(async (_host, target) => {
    const entry = state[target];
    if (entry instanceof Error) throw entry;
    return entry ?? target;
  });
  await setProjectDirectories(
    key,
    [
      { path: '/srv/reference', access: 'read' },
      { path: '/srv/gone', access: 'write' },
    ],
    () => {},
  );
  h.row = {
    ...h.row,
    projectDir: '/srv/project',
    workingDir: '/srv/project',
    remoteHostId: 'ssh-missing',
    extraDirs: '[]',
    writableDirs: '[]',
  };
  const setExtraDirs = vi.fn(async () => {});
  const setWritableDirs = vi.fn(async () => {});
  const session = { id: 'remote-missing', capabilities, setExtraDirs, setWritableDirs } as unknown as Session;

  await expect(applyProjectDirectoriesForTurn(session)).resolves.toBeUndefined();
  expect(setExtraDirs).toHaveBeenLastCalledWith(['/srv/reference'], null, {
    hostId: 'ssh-missing',
    directories: ['/srv/reference'],
  });
  expect(setWritableDirs).toHaveBeenLastCalledWith([], {
    hostId: 'ssh-missing',
    directories: [],
  });

  state['/srv/gone'] = new Error('Remote working directory is unavailable');
  setExtraDirs.mockClear();
  await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('unavailable');
  expect(setExtraDirs).not.toHaveBeenCalled();

  state['/srv/gone'] = Object.assign(new Error('Remote working directory is inaccessible'), { code: 'EACCES' });
  await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('inaccessible');
  expect(setExtraDirs).not.toHaveBeenCalled();

  state['/srv/gone'] = Object.assign(new Error('Remote working directory is unavailable'), { code: 'ENOENT' });
  state['/srv/project'] = Object.assign(new Error('Remote working directory is unavailable'), { code: 'ENOENT' });
  await expect(applyProjectDirectoriesForTurn(session)).rejects.toThrow('unavailable');
  expect(setExtraDirs).not.toHaveBeenCalled();
});
