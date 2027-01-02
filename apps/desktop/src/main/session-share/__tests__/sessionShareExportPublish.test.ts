import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../utils/pinnedDirectory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/pinnedDirectory.js')>();
  return { ...actual, publishPinnedSibling: vi.fn(actual.publishPinnedSibling) };
});

const { createSessionShareExporter } = await import('../sessionShareExportCore.js');
const { publishPinnedSibling } = await import('../../utils/pinnedDirectory.js');
const { openPayload } = await import('../xdtshareCrypto.js');

const owner = { key: 'owner:a:1' };
const session = {
  id: 'xdt-session-1', title: 'task', workingDir: '/nowhere', workspaceKind: 'project', model: 'm', effort: 'high',
  permissionMode: 'ask', status: 'active', sdkSessionId: null, totalTokenUsage: 0, totalCostUsd: 0,
  contextTokens: 0, contextWindow: 1, fastMode: 0, planModeEnabled: 0, agentKind: 'cc', orcaRole: null,
  remoteHostId: null, agentDeviceId: null, codexHistoryHasProductPrompt: null, clearedAt: null,
  userSendAt: 1, createdAt: 1, updatedAt: 1,
};
const message = {
  id: 'm1', clientId: 'c1', role: 'user', content: JSON.stringify([{ type: 'text', text: 'hello' }]),
  toolUseId: null, agentMeta: null, agentKind: 'cc', createdAt: 1, rewindAt: null,
};
const unused = () => { throw new Error('unused'); };
const { exportSessionShare } = createSessionShareExporter({
  activeOwnerScopeKey: () => owner.key,
  getDbClient: () => ({
    query: async () => [message],
    queryOne: async () => session,
  }) as never,
  getActiveTeamByLead: async () => null,
  collectClaudeSdkSessionIds: async () => ({ ids: [], activeId: null }),
  dumpCodexThreadStateRows: unused,
  readCodexThreadStorageReadOnly: async () => undefined,
  defaultClaudeConfigDirCandidates: () => [],
  readBoundClaudeConfigDir: () => undefined,
  resolveImageUrl: unused,
  resolveVideoUrl: unused,
  resolveModelUrl: unused,
  resolveCindyMediaUrl: unused,
  cindyMediaBlobsRoot: () => '/nowhere',
  legacyMediaRoot: () => '/nowhere',
  appVersion: () => '0.0.0',
});

type Handle = Awaited<ReturnType<typeof fs.promises.open>>;
const failure = (code: string) => Object.assign(new Error(code), { code });

let folder: string;
let target: string;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'xdtshare-publish-'));
  target = path.join(folder, 'task.cshare');
  owner.key = 'owner:a:1';
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.chmodSync(folder, 0o700);
  fs.rmSync(folder, { recursive: true, force: true });
});

const run = (assertStillValid?: () => void) =>
  exportSessionShare({ sessionId: 'xdt-session-1', targetPath: target, targetIdentity: null }, assertStillValid);

const left = () => fs.readdirSync(folder).sort();

const identity = () => ({ content: fs.readFileSync(target, 'utf8'), ino: fs.lstatSync(target, { bigint: true }).ino });

const takeOver = (content = 'theirs') => {
  const incoming = path.join(folder, 'incoming');
  fs.writeFileSync(incoming, content);
  fs.renameSync(incoming, target);
};

async function expectArchive() {
  const zip = await JSZip.loadAsync(openPayload(fs.readFileSync(target), undefined).zipBytes);
  expect(zip.file('manifest.json')).toBeTruthy();
}

function refuseLink(code = 'ENOTSUP', meanwhile?: (source: string) => void) {
  return vi.spyOn(fs.promises, 'link').mockImplementation(async (source) => {
    meanwhile?.(String(source));
    throw failure(code);
  });
}

function onTargetHandle(patch: (handle: Handle) => void) {
  const open = fs.promises.open.bind(fs.promises);
  const opened = vi.fn();
  vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
    const handle = await open(file, flags, mode);
    if (path.basename(String(file)) === path.basename(target)) {
      opened(flags);
      patch(handle);
    }
    return handle;
  });
  return opened;
}

function onWrite(replacement: (write: (bytes: Buffer) => Promise<void>, bytes: Buffer) => Promise<void>) {
  return onTargetHandle((handle) => {
    const write = handle.writeFile.bind(handle);
    handle.writeFile = (async (bytes: Buffer) => replacement((part) => write(part), bytes)) as Handle['writeFile'];
  });
}

function afterClose(then: () => void) {
  return onTargetHandle((handle) => {
    const close = handle.close.bind(handle);
    let first = true;
    handle.close = async () => {
      await close();
      if (!first) return;
      first = false;
      then();
    };
  });
}

it('does not fall back on Windows', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const refused = failure('EPERM');
  vi.mocked(publishPinnedSibling).mockRejectedValueOnce(refused);
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  try {
    await expect(run()).rejects.toBe(refused);
  } finally {
    Object.defineProperty(process, 'platform', platform);
  }
  expect(left()).toEqual([]);
});

describe.skipIf(process.platform === 'win32')('publishing a new export without hard links', () => {
  it.each(['EPERM', 'ENOTSUP', 'EOPNOTSUPP'])('writes the new file exclusively when link reports %s', async (code) => {
    const link = refuseLink(code);
    let remaining: string[] = [];
    const opened = onTargetHandle(() => { remaining = left(); });
    await expect(run()).resolves.toMatchObject({ status: 'ok' });
    expect(link).toHaveBeenCalledTimes(1);
    expect(opened.mock.calls).toEqual([['wx']]);
    expect(remaining).toEqual(['task.cshare']);
    expect(left()).toEqual(['task.cshare']);
    await expectArchive();
  });

  it.each(['EACCES', 'EIO', 'ENOSPC', 'EXDEV'])('passes %s from link through without writing', async (code) => {
    const refused = failure(code);
    vi.spyOn(fs.promises, 'link').mockRejectedValue(refused);
    const opened = onTargetHandle(() => undefined);
    await expect(run()).rejects.toBe(refused);
    expect(opened).not.toHaveBeenCalled();
    expect(left()).toEqual([]);
  });

  it.each(['EEXIST', 'ENOTSUP'])('keeps a file that appeared before publishing when link reports %s', async (code) => {
    let theirs: ReturnType<typeof identity> | undefined;
    refuseLink(code, () => { fs.writeFileSync(target, 'theirs'); theirs = identity(); });
    await expect(run()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(identity()).toEqual(theirs);
    expect(left()).toEqual(['task.cshare']);
  });

  it('refuses to publish when the staged file changed during the link attempt', async () => {
    let staged = '';
    refuseLink('ENOTSUP', (source) => {
      staged = path.basename(source);
      fs.writeFileSync(path.join(folder, 'incoming'), 'theirs');
      fs.renameSync(path.join(folder, 'incoming'), path.join(folder, staged));
    });
    await expect(run()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(left()).toEqual([staged]);
    expect(fs.readFileSync(path.join(folder, staged), 'utf8')).toBe('theirs');
  });

  it('removes its partial file and reports the write failure', async () => {
    refuseLink();
    const full = failure('ENOSPC');
    onWrite(async (write, bytes) => { await write(bytes.subarray(0, 10)); throw full; });
    await expect(run()).rejects.toBe(full);
    expect(left()).toEqual([]);
  });

  it('keeps a file that replaced the partial one before the write failed', async () => {
    refuseLink();
    const full = failure('ENOSPC');
    let theirs: ReturnType<typeof identity> | undefined;
    onWrite(async (write, bytes) => {
      await write(bytes.subarray(0, 10));
      takeOver();
      theirs = identity();
      throw full;
    });
    await expect(run()).rejects.toBe(full);
    expect(identity()).toEqual(theirs);
    expect(left()).toEqual(['task.cshare']);
  });

  it.each(['shorter', 'same-size'])('does not report success when a %s file replaced the target during the write', async (length) => {
    refuseLink();
    let theirs = 'theirs';
    onWrite(async (write, bytes) => {
      await write(bytes);
      if (length === 'same-size') theirs = 't'.repeat(bytes.length);
      takeOver(theirs);
    });
    await expect(run()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(identity().content).toBe(theirs);
    expect(left()).toEqual(['task.cshare']);
  });

  it('does not report success when the target was moved during the write', async () => {
    refuseLink();
    onWrite(async (write, bytes) => { await write(bytes); fs.renameSync(target, path.join(folder, 'moved')); });
    await expect(run()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(left()).toEqual(['moved']);
  });

  it('rejects and removes an incomplete file', async () => {
    refuseLink();
    onWrite(async (write, bytes) => write(bytes.subarray(0, 10)));
    await expect(run()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(left()).toEqual([]);
  });

  it.each(['before the write', 'during the write', 'during close'])('withdraws the file when the account changes %s', async (moment) => {
    refuseLink();
    const switchAccount = () => { owner.key = 'owner:b:1'; };
    let wrote = false;
    if (moment === 'before the write') {
      onTargetHandle((handle) => {
        const write = handle.writeFile.bind(handle);
        handle.writeFile = async (bytes) => { wrote = true; await write(bytes); };
        switchAccount();
      });
    } else if (moment === 'during the write') {
      onWrite(async (write, bytes) => { await write(bytes); switchAccount(); });
    } else {
      afterClose(switchAccount);
    }
    await expect(run()).rejects.toMatchObject({ code: 'SHARE_EXPORT_FAILED' });
    expect(wrote).toBe(false);
    expect(left()).toEqual([]);
  });

  it('checks the caller again after the write when the directory is pinned', async () => {
    refuseLink();
    let revoked = false;
    const stale = failure('PRECONDITION_FAILED');
    onWrite(async (write, bytes) => { await write(bytes); revoked = true; });
    await expect(run(() => { if (revoked) throw stale; })).rejects.toBe(stale);
    expect(left()).toEqual([]);
  });

  it.each(['ours', 'replaced'])('reports a close failure and only removes the file when it is %s', async (state) => {
    refuseLink();
    const broken = failure('EIO');
    afterClose(() => {
      if (state === 'replaced') takeOver();
      throw broken;
    });
    await expect(run()).rejects.toBe(broken);
    expect(left()).toEqual(state === 'ours' ? [] : ['task.cshare']);
    if (state === 'replaced') expect(identity().content).toBe('theirs');
  });

  it.skipIf(process.getuid?.() === 0)('keeps the first error when the partial file cannot be removed', async () => {
    refuseLink();
    const full = failure('ENOSPC');
    onWrite(async (write, bytes) => {
      await write(bytes.subarray(0, 10));
      fs.chmodSync(folder, 0o500);
      throw full;
    });
    await expect(run()).rejects.toBe(full);
    expect(left()).toEqual(['task.cshare']);
  });
});
