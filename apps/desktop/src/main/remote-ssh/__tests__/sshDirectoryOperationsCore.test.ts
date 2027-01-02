import { unlinkSync, writeFileSync } from 'node:fs';
import { link, symlink, mkdtemp, mkdir, readFile, rename, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../shared/ipc-errors.js';
import { captureSshAgentSession, captureSshKeySelection, createSshKeyOperations } from '../sshKeyOperationsCore.js';
import { selectDesktopCodexAuth, sshCodexAuthActions } from '../sshCodexAuthCore.js';
import { buildInstallCommand, listLocalSshKeys } from '../ssh-keys.js';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../../logger.js', async (importOriginal) => {
  const logger = await importOriginal<typeof import('../../logger.js')>();
  return { ...logger, createLogger: (scope: string) => ({ ...logger.createLogger(scope), warn }) };
});

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true }))); });

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-key-selection-'));
  roots.push(root);
  const directory = path.join(root, 'keys');
  const file = path.join(directory, 'fixture');
  const pub = file + '.pub';
  const privateMarker = 'inert private fixture';
  const publicMarker = 'ssh-ed25519 AAAA fixture';
  await mkdir(directory);
  const writePair = async () => {
    await writeFile(file, privateMarker);
    await writeFile(pub, publicMarker);
  };
  await writePair();
  let agentEpoch = 1;
  let current = true;
  const check = () => { if (!current) throw Error('retired'); };
  const agent = vi.fn(async () => ({ success: true, failureReason: null, errorHint: null, stderr: '' }));
  const generate = vi.fn(async () => {
    await writePair();
    return { privateKeyPath: file, pubkeyPath: pub, pubkeyContent: publicMarker, fingerprintSha256: null };
  });
  const api = createSshKeyOperations({
    directory,
    captureAgent() {
      const original = agentEpoch;
      return () => { if (original !== agentEpoch) throw Error('agent changed'); };
    },
    generate, load: agent,
    async list(options) {
      options?.selected(captureSshKeySelection(directory, pub));
      return [];
    },
  });
  const document = {};
  await api.list(document, check);
  return { api, document, check, changeAgent() { agentEpoch++; }, retire() { current = false; },
    agent, generate, writePair, directory, file, pub, publicMarker };
}

describe('SSH public key selection and agent admission', () => {
  it('keeps the 4096-byte key selectable when a longer key and unrelated changes share the directory', async () => {
    const f = await setup();
    const boundaryPath = path.join(f.directory, 'boundary');
    const oversizedPath = path.join(f.directory, 'oversized');
    const boundaryContent = f.publicMarker.padEnd(4096, 'x');
    const removed = path.join(f.directory, 'known_hosts.old');
    const added = path.join(f.directory, 'known_hosts');
    await writeFile(boundaryPath, 'inert private fixture');
    await writeFile(boundaryPath + '.pub', boundaryContent);
    await writeFile(oversizedPath, 'inert private fixture');
    await writeFile(oversizedPath + '.pub', boundaryContent + 'x');
    await writeFile(removed, 'inert file');
    await utimes(f.directory, 1, 1);
    const api = createSshKeyOperations({
      directory: f.directory, list: listLocalSshKeys, generate: f.generate, load: f.agent,
      captureAgent: () => () => {
        unlinkSync(removed);
        writeFileSync(added, 'unrelated change');
        throw Error('fake agent offline');
      },
    });
    const listed = await api.list(f.document, f.check);
    expect(await readFile(added, 'utf8')).toBe('unrelated change');
    expect(listed.keys.map(key => key.pubkeyPath).sort()).toEqual([boundaryPath + '.pub', f.pub].sort());
    expect(await api.read(f.document, boundaryPath + '.pub', f.check)).toBe(boundaryContent);
    expect(() => api.checkPublic(f.document, oversizedPath + '.pub', f.check)).toThrow('PRECONDITION_FAILED');
  });

  it.each(['public file', 'directory', 'private file', 'other document'])('rejects a changed %s before loading the key', async change => {
    const f = await setup();
    expect(await f.api.read(f.document, f.pub, f.check)).toBe(f.publicMarker);
    let document = f.document;
    if (change === 'directory') {
      await rename(f.directory, f.directory + '-old');
      await mkdir(f.directory);
      await f.writePair();
    } else if (change === 'other document') {
      document = {};
    } else {
      const replace = change === 'public file' ? f.pub : f.file;
      await rename(replace, replace + '-old');
      await writeFile(replace, 'foreign');
    }
    await expect(async () => f.api.read(document, f.pub, f.check)).rejects.toThrow('PRECONDITION_FAILED');
    await expect(f.api.load(document, { privateKeyPath: f.file }, f.check)).rejects.toThrow('PRECONDITION_FAILED');
    expect(f.agent).toHaveBeenCalledTimes(0);
  });

  it('agent replacement aborts load; displaying the install command executes nothing', async () => {
    const f = await setup();
    f.api.checkPublic(f.document, f.pub, f.check);
    expect(buildInstallCommand('fixture', 'example.invalid', 22, f.pub, 'linux')).toContain('fixture@example.invalid');
    f.changeAgent();
    await expect(f.api.load(f.document, { privateKeyPath: f.file }, f.check)).rejects.toThrow('agent changed');
    expect(f.agent).not.toHaveBeenCalled();
    expect(f.generate).not.toHaveBeenCalled();
    await f.api.list(f.document, f.check);
    expect((await f.api.load(f.document, { privateKeyPath: f.file }, f.check)).result.success).toBe(true);
    f.retire();
    await expect(f.api.load(f.document, { privateKeyPath: f.file }, f.check)).rejects.toThrow('retired');
    expect(f.agent).toHaveBeenCalledTimes(1);
  });

  it('dispatches the selected pathname and expires a selection with its original lease', async () => {
    const f = await setup();
    let valid = true;
    const scope = () => { if (!valid) throw Error('selection lease expired'); };
    await f.api.list(f.document, f.check, scope);
    const alternate = f.directory + path.sep + ['unused', '..', path.basename(f.file)].join(path.sep);
    await f.api.load(f.document, { privateKeyPath: alternate }, f.check);
    expect(f.agent).toHaveBeenCalledWith({ privateKeyPath: f.file }, expect.any(Function));
    valid = false;
    await expect(f.api.load(f.document, { privateKeyPath: alternate }, f.check)).rejects.toThrow('selection lease expired');
    expect(f.agent).toHaveBeenCalledTimes(1);
  });

  it('binds the default Windows agent pipe to the original server process', () => {
    let identity = 'process-1';
    const inspect = vi.fn(() => identity);
    const check = captureSshAgentSession(() => undefined, 'win32', inspect);
    check();
    expect(inspect).toHaveBeenCalledWith(String.raw`\\.\pipe\openssh-ssh-agent`);
    identity = 'process-2';
    expect(check).toThrow('PRECONDITION_FAILED');
  });

  it('generation has its own receipt when the original agent disappears', async () => {
    const f = await setup();
    await rm(f.file);
    await rm(f.pub);
    f.generate.mockImplementationOnce(async () => {
      await f.writePair();
      f.changeAgent();
      return { privateKeyPath: f.file, pubkeyPath: f.pub, pubkeyContent: f.publicMarker, fingerprintSha256: null };
    });
    const receipt = await f.api.generate(f.document, { name: 'fixture' }, f.check);
    expect(receipt).toMatchObject({ result: { pubkeyPath: f.pub }, agentLoaded: false, agentFailureReason: 'agent_unavailable' });
    expect(f.generate).toHaveBeenCalledTimes(1);
    expect(f.agent).not.toHaveBeenCalled();
    expect(await readFile(f.pub, 'utf8')).toBe(f.publicMarker);
  });
});

describe('linked SSH resources', () => {
  it('logs only the failing stage and a safe code when Codex login cannot be read or confirmed', async () => {
    warn.mockClear();
    const failure = Object.assign(new Error('private login material'), { code: 'ECONNRESET' });
    const inspect = vi.fn().mockRejectedValue(new Error('private probe response'));
    const restart = vi.fn();
    const actions = sshCodexAuthActions({ id: 'private host', async exec(_command, options) {
      options?.beforeDispatch?.();
      throw failure;
    } }, () => {}, {
      async select() {
        return { current() {}, async publish(host) { await host.exec('fixture publish'); } };
      },
      inspect, restart,
    });

    await expect(actions.check()).rejects.toThrow('[SSH_EXEC_FAILED] Could not check the remote Codex login');
    await expect(actions.sync()).rejects.toThrow('[RESULT_UNKNOWN] The original SSH connection did not confirm the update');
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(restart).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([
      ['Codex login check failed stage=inspect code=UNKNOWN'],
      ['Codex login sync failed stage=publish code=ECONNRESET'],
    ]);
  });

  it('distinguishes pre-input refusal, channel-open transport failure, and post-input failure for stdin Codex pushes', async () => {
    warn.mockClear();
    let held = false;
    const inspect = vi.fn().mockResolvedValue({ remoteExists: false, remoteMtime: null });
    const restart = vi.fn();
    const actionsRefusal = sshCodexAuthActions(
      {
        id: 'stdin-host',
        async exec(_command, options) {
          options?.beforeDispatch?.();
          held = true;
          options?.beforeInput?.();
          return { stdout: 'OK\n', stderr: '', exitCode: 0, signal: null };
        },
      },
      () => {
        if (held) throw createIpcError('PRECONDITION_FAILED', 'profile held');
      },
      {
        async select() {
          return { current() {}, async publish(host) { await host.exec('fixture publish', { input: '{"token":"secret"}' }); } };
        },
        inspect,
        restart,
      },
    );
    await expect(actionsRefusal.sync()).rejects.toThrow('[PRECONDITION_FAILED] profile held');
    expect(inspect).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();

    const channelErr = Object.assign(new Error('raw ssh channel open details'), { code: 'ECONNRESET' });
    const actionsOpenFail = sshCodexAuthActions(
      {
        id: 'stdin-host',
        async exec(_command, options) {
          options?.beforeDispatch?.();
          throw channelErr;
        },
      },
      () => {},
      {
        async select() {
          return { current() {}, async publish(host) { await host.exec('fixture publish', { input: '{"token":"secret"}' }); } };
        },
        inspect,
        restart,
      },
    );
    await expect(actionsOpenFail.sync()).rejects.toThrow('[SSH_EXEC_FAILED] Could not update the remote Codex login');
    expect(inspect).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['Codex login sync failed stage=publish code=ECONNRESET']]);

    warn.mockClear();
    const actionsAfterInput = sshCodexAuthActions(
      {
        id: 'stdin-host',
        async exec(_command, options) {
          options?.beforeDispatch?.();
          options?.beforeInput?.();
          throw channelErr;
        },
      },
      () => {},
      {
        async select() {
          return { current() {}, async publish(host) { await host.exec('fixture publish', { input: '{"token":"secret"}' }); } };
        },
        inspect,
        restart,
      },
    );
    await expect(actionsAfterInput.sync()).rejects.toThrow('[RESULT_UNKNOWN] The original SSH connection did not confirm the update');
    expect(inspect).toHaveBeenCalledTimes(1);
    expect(restart).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['Codex login sync failed stage=publish code=ECONNRESET']]);

    warn.mockClear();
    inspect.mockClear();
    const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-codex-unlink-'));
    roots.push(root);
    const managed = path.join(root, 'managed-auth.json');
    const system = path.join(root, 'system-auth.json');
    await writeFile(system, '{"token":"fixture"}');
    const actionsDeleted = sshCodexAuthActions(
      {
        id: 'stdin-host',
        async exec(_command, options) {
          options?.beforeDispatch?.();
          await rm(system);
          options?.beforeInput?.();
          return { stdout: 'OK\n', stderr: '', exitCode: 0, signal: null };
        },
      },
      () => {},
      {
        select: check => selectDesktopCodexAuth(managed, system, check, async (host, content) => {
          await host.exec('fixture publish', { input: content });
        }),
        inspect,
        restart,
      },
    );
    await expect(actionsDeleted.sync()).rejects.toThrow('[PRECONDITION_FAILED] The selected SSH resource changed');
    expect(inspect).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();

    warn.mockClear();
    let denied = false;
    const actionsAccessDenied = sshCodexAuthActions(
      {
        id: 'stdin-host',
        async exec(_command, options) {
          options?.beforeDispatch?.();
          denied = true;
          options?.beforeInput?.();
          return { stdout: 'OK\n', stderr: '', exitCode: 0, signal: null };
        },
      },
      () => {},
      {
        async select() {
          return {
            current() {
              if (denied) {
                throw Object.assign(new Error('EACCES: permission denied, lstat /private/secret/.codex/auth.json'), {
                  code: 'EACCES',
                  errno: -13,
                });
              }
            },
            async publish(host) { await host.exec('fixture publish', { input: '{"token":"secret"}' }); },
          };
        },
        inspect,
        restart,
      },
    );
    await expect(actionsAccessDenied.sync()).rejects.toThrow('[PRECONDITION_FAILED] The selected SSH resource changed');
    expect(inspect).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['Codex login sync failed stage=publish code=UNKNOWN']]);

    warn.mockClear();
    let oneShotDenied = false;
    const actionsTransientAccessDenied = sshCodexAuthActions(
      {
        id: 'stdin-host',
        async exec(_command, options) {
          options?.beforeDispatch?.();
          oneShotDenied = true;
          options?.beforeInput?.();
          return { stdout: 'OK\n', stderr: '', exitCode: 0, signal: null };
        },
      },
      () => {},
      {
        async select() {
          return {
            current() {
              if (oneShotDenied) {
                oneShotDenied = false;
                throw Object.assign(new Error('EACCES: transient permission denied, lstat /private/secret/.codex/auth.json'), {
                  code: 'EACCES',
                  errno: -13,
                });
              }
            },
            async publish(host) { await host.exec('fixture publish', { input: '{"token":"secret"}' }); },
          };
        },
        inspect,
        restart,
      },
    );
    await expect(actionsTransientAccessDenied.sync()).rejects.toThrow('[PRECONDITION_FAILED] The selected SSH resource changed');
    expect(inspect).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['Codex login sync failed stage=publish code=UNKNOWN']]);

    warn.mockClear();
    const execNeverCalled = vi.fn();
    const actionsReadFail = sshCodexAuthActions(
      { id: 'stdin-host', exec: execNeverCalled },
      () => {},
      {
        async select() {
          return {
            current() {},
            async publish() {
              throw Object.assign(new Error('EACCES: permission denied, open /private/secret/.codex/auth.json'), {
                code: 'EACCES',
                errno: -13,
              });
            },
          };
        },
        inspect,
        restart,
      },
    );
    await expect(actionsReadFail.sync()).rejects.toThrow('[PRECONDITION_FAILED] Could not read the local Codex login');
    expect(execNeverCalled).not.toHaveBeenCalled();
    expect(inspect).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
    expect(warn.mock.calls).toEqual([['Codex login sync failed stage=read code=UNKNOWN']]);
  });

  it.each(['symlink', 'hardlink'])('checks and syncs the shared %s and refuses a replaced binding', async topology => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-shared-login-'));
    roots.push(root);
    const managed = path.join(root, 'codex-home', 'auth.json');
    const system = path.join(root, 'system', 'auth.json');
    await mkdir(path.dirname(managed));
    await mkdir(path.dirname(system));
    await writeFile(system, 'fixture-login');
    if (topology === 'symlink') await symlink(system, managed, 'file');
    else await link(system, managed);
    const check = () => {};
    const publish = vi.fn(async () => {});
    const restart = vi.fn(async () => ({ ok: true as const }));
    let afterSelect: () => Promise<void> = async () => {};
    const actions = sshCodexAuthActions({ id: 'fixture', exec: vi.fn() }, check, {
      async select(current) {
        const selected = await selectDesktopCodexAuth(managed, system, current, publish);
        await afterSelect();
        return selected;
      },
      inspect: async () => ({ remoteExists: false, remoteMtime: null }), restart,
    });
    expect((await actions.check()).localExists).toBe(true);
    expect((await actions.sync()).ok).toBe(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'fixture-login');
    publish.mockClear(); restart.mockClear();
    if (topology === 'symlink') {
      const beforeRemoval = await selectDesktopCodexAuth(managed, system, check, publish);
      await rm(system);
      expect(() => beforeRemoval!.current()).toThrow();
      expect((await actions.check()).localExists).toBe(false);
      await expect(actions.sync()).rejects.toThrow('SSH_AGENT_NOT_INSTALLED');
      await writeFile(system, 'fixture-login');
      const original = await selectDesktopCodexAuth(managed, system, check, publish);
      await rename(managed, managed + '.old');
      await symlink(system, managed, 'file');
      expect(() => original!.current()).toThrow('PRECONDITION_FAILED');
    }
    afterSelect = async () => {
      await rename(managed, managed + '.previous');
      await writeFile(system + '.other', 'unselected');
      await symlink(system + '.other', managed, 'file');
    };
    await expect(actions.sync()).rejects.toThrow('PRECONDITION_FAILED');
    await expect(actions.check()).rejects.toThrow('PRECONDITION_FAILED');
    expect(publish).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
  });

  it('lists and generates through a linked directory and rejects retargeted selections', async () => {
    const f = await setup();
    const directory = path.join(path.dirname(f.directory), '.ssh');
    await symlink(f.directory, directory, 'junction');
    const key = path.join(directory, 'fixture');
    let beforeGenerate: () => Promise<void> = async () => {};
    let writes = 0;
    const api = createSshKeyOperations({ directory, list: listLocalSshKeys, captureAgent: () => () => { throw Error('fake agent offline'); },
      load: f.agent, generate: async (_input, admit, dir) => {
        await beforeGenerate();
        admit?.();
        writes++;
        const file = path.join(dir!, 'generated');
        await writeFile(file, 'fixture');
        await writeFile(file + '.pub', f.publicMarker);
        return { privateKeyPath: file, pubkeyPath: file + '.pub', pubkeyContent: f.publicMarker, fingerprintSha256: null };
      } });
    const listed = await api.list(f.document, f.check);
    expect(listed.keys.map(k => k.privateKeyPath)).toEqual([key]);
    expect(await api.read(f.document, key + '.pub', f.check)).toBe(f.publicMarker);
    const created = await api.generate(f.document, {}, f.check);
    expect(created.result.pubkeyPath).toBe(path.join(directory, 'generated.pub'));
    beforeGenerate = async () => {
      await rename(directory, directory + '.old');
      await mkdir(directory + '.other');
      await symlink(directory + '.other', directory, 'junction');
    };
    await expect(api.generate(f.document, {}, f.check)).rejects.toThrow('PRECONDITION_FAILED');
    expect(writes).toBe(1);
    await expect(api.load(f.document, { privateKeyPath: key }, f.check)).rejects.toThrow();
    expect(f.agent).not.toHaveBeenCalled();
  });

  it('returns an empty list when the SSH directory is a dangling symlink', async () => {
    const f = await setup();
    const dangling = path.join(path.dirname(f.directory), 'dangling-ssh');
    await symlink(path.join(path.dirname(f.directory), 'missing-target'), dangling, 'junction');
    const api = createSshKeyOperations({
      directory: dangling,
      list: listLocalSshKeys,
      captureAgent: () => () => { throw Error('fake agent offline'); },
      generate: f.generate,
      load: f.agent,
    });
    expect(await api.list(f.document, f.check)).toEqual({ keys: [] });
  });
});
