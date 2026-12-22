import { execFile } from 'node:child_process';
import { link, lstat, mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { selectDesktopCodexAuth, sshCodexAuthActions } from '../sshCodexAuthCore.js';
import { captureCodexAuthFile, captureSshLocalFile } from '../sshLocalFileCore.js';

const execFileAsync = promisify(execFile);

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function makeRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'fixture-codex-symlink-'));
  roots.push(root);
  return root;
}

function createAuthActions(
  managed: string,
  system: string,
  options?: { afterSelect?: () => Promise<void> },
) {
  const check = () => {};
  const publish = vi.fn(async () => {});
  const restart = vi.fn(async () => ({ ok: true as const }));
  const actions = sshCodexAuthActions({ id: 'fixture-host', exec: vi.fn() }, check, {
    async select(current) {
      const selected = await selectDesktopCodexAuth(managed, system, current, publish);
      await options?.afterSelect?.();
      return selected;
    },
    inspect: async () => ({ remoteExists: false, remoteMtime: null }),
    restart,
  });
  return { actions, publish, restart, check };
}

describe('captureCodexAuthFile symlink resolution and chain attestation', () => {
  it.each(['absolute', 'relative'] as const)(
    'checks and syncs 2-hop managed -> system -> real with %s symlink targets',
    async mode => {
      const root = await makeRoot();
      const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
      const system = path.join(root, 'home', '.codex', 'auth.json');
      const real = path.join(root, 'dotfiles', 'codex', 'auth-real.json');
      await Promise.all([
        mkdir(path.dirname(managed), { recursive: true }),
        mkdir(path.dirname(system), { recursive: true }),
        mkdir(path.dirname(real), { recursive: true }),
      ]);
      const payload = '{"tokens":{"access_token":"dummy-token-2hop"}}';
      await writeFile(real, payload);

      const systemTarget = mode === 'absolute' ? real : path.relative(path.dirname(system), real);
      const managedTarget = mode === 'absolute' ? system : path.relative(path.dirname(managed), system);
      await symlink(systemTarget, system, 'file');
      await symlink(managedTarget, managed, 'file');

      const { actions, publish, restart } = createAuthActions(managed, system);
      expect(await actions.check()).toEqual({
        localExists: true,
        remoteExists: false,
        remoteMtime: null,
      });
      expect(await actions.sync()).toEqual({ ok: true, daemonRestart: { ok: true } });
      expect(publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), payload);
      expect(restart).toHaveBeenCalledTimes(1);
    },
  );

  it('resolves relative symlink targets against the physical parent directory when a parent dir is symlinked', async () => {
    const root = await makeRoot();
    const realCodexDir = path.join(root, 'store', 'nested', 'codex');
    const realTarget = path.join(root, 'store', 'nested', 'secrets', 'auth-real.json');
    const linkedCodexDir = path.join(root, 'home', '.codex');
    const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
    await Promise.all([
      mkdir(realCodexDir, { recursive: true }),
      mkdir(path.dirname(realTarget), { recursive: true }),
      mkdir(path.dirname(linkedCodexDir), { recursive: true }),
      mkdir(path.dirname(managed), { recursive: true }),
    ]);
    const payload = '{"tokens":{"access_token":"dummy-physical-relative"}}';
    await writeFile(realTarget, payload);
    await symlink(realCodexDir, linkedCodexDir, 'dir');
    await symlink(path.join('..', 'secrets', 'auth-real.json'), path.join(realCodexDir, 'auth.json'), 'file');
    const system = path.join(linkedCodexDir, 'auth.json');
    await symlink(system, managed, 'file');

    const { actions, publish } = createAuthActions(managed, system);
    expect((await actions.check()).localExists).toBe(true);
    expect((await actions.sync()).ok).toBe(true);
    expect(publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), payload);
  });

  it('checks and syncs direct system -> real and multi-hop symlink chains when managed is absent or linked', async () => {
    const root = await makeRoot();
    const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
    const system = path.join(root, 'home', '.codex', 'auth.json');
    const hop1 = path.join(root, 'links-a', 'hop1.json');
    const hop2 = path.join(root, 'links-b', 'hop2.json');
    const real = path.join(root, 'vault', 'auth-real.json');
    await Promise.all([
      mkdir(path.dirname(managed), { recursive: true }),
      mkdir(path.dirname(system), { recursive: true }),
      mkdir(path.dirname(hop1), { recursive: true }),
      mkdir(path.dirname(hop2), { recursive: true }),
      mkdir(path.dirname(real), { recursive: true }),
    ]);
    const payload = '{"tokens":{"access_token":"dummy-multihop"}}';
    await writeFile(real, payload);
    await symlink(path.relative(path.dirname(hop2), real), hop2, 'file');
    await symlink(hop2, hop1, 'file');
    await symlink(path.relative(path.dirname(system), hop1), system, 'file');

    const direct = createAuthActions(managed, system);
    expect((await direct.actions.check()).localExists).toBe(true);
    expect((await direct.actions.sync()).ok).toBe(true);
    expect(direct.publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), payload);

    await symlink(system, managed, 'file');
    const chained = createAuthActions(managed, system);
    expect((await chained.actions.check()).localExists).toBe(true);
    expect((await chained.actions.sync()).ok).toBe(true);
    expect(chained.publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), payload);
  });

  // symlink-platform-skip: Windows NTFS cannot hard-link a symbolic link itself via POSIX ln -P.
  it.skipIf(process.platform === 'win32')(
    'checks and syncs acyclic hard-linked relative symlinks across nested directories while rejecting same-directory symlink loops',
    async () => {
    const root = await makeRoot();
    const real = path.join(root, 'auth.json');
    const dirA = path.join(root, 'a');
    const dirB = path.join(dirA, 'b');
    const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
    const parentLink = path.join(dirA, 'auth.json');
    const nestedLink = path.join(dirB, 'auth.json');
    await Promise.all([
      mkdir(dirB, { recursive: true }),
      mkdir(path.dirname(managed), { recursive: true }),
    ]);
    const payload = '{"tokens":{"access_token":"dummy-hardlinked-relative-symlink"}}';
    await writeFile(real, payload);
    await symlink('../auth.json', parentLink, 'file');
    await execFileAsync('ln', ['-P', parentLink, nestedLink]);

    const [parentStat, nestedStat] = await Promise.all([
      lstat(parentLink, { bigint: true }),
      lstat(nestedLink, { bigint: true }),
    ]);
    expect(parentStat.isSymbolicLink()).toBe(true);
    expect(nestedStat.isSymbolicLink()).toBe(true);
    expect(nestedStat.dev).toBe(parentStat.dev);
    expect(nestedStat.ino).toBe(parentStat.ino);

    const direct = createAuthActions(managed, nestedLink);
    expect((await direct.actions.check()).localExists).toBe(true);
    expect((await direct.actions.sync()).ok).toBe(true);
    expect(direct.publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), payload);

    await symlink(nestedLink, managed, 'file');
    const chained = createAuthActions(managed, nestedLink);
    expect((await chained.actions.check()).localExists).toBe(true);
    expect((await chained.actions.sync()).ok).toBe(true);
    expect(chained.publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), payload);

    let mutated = false;
    const toctou = createAuthActions(managed, nestedLink, {
      async afterSelect() {
        mutated = true;
        await rm(parentLink);
      },
    });
    await expect(toctou.actions.sync()).rejects.toThrow('PRECONDITION_FAILED');
    expect(mutated).toBe(true);
    expect(toctou.publish).not.toHaveBeenCalled();

    const loopDir = path.join(root, 'same-dir-loop');
    await mkdir(loopDir, { recursive: true });
    const loopA = path.join(loopDir, 'loop-a.json');
    const loopB = path.join(loopDir, 'loop-b.json');
    await symlink('loop-b.json', loopA, 'file');
    await execFileAsync('ln', ['-P', loopA, loopB]);
    expect(() => captureCodexAuthFile(loopA, loopA)).toThrow('PRECONDITION_FAILED');
  });

  it.each(['missing-file', 'missing-dir', 'enotdir-parent'] as const)(
    'returns null and reports localExists=false for dangling system symlink (%s)',
    async kind => {
      const root = await makeRoot();
      const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
      const system = path.join(root, 'home', '.codex', 'auth.json');
      await Promise.all([
        mkdir(path.dirname(managed), { recursive: true }),
        mkdir(path.dirname(system), { recursive: true }),
      ]);

      let target: string;
      if (kind === 'missing-file') {
        target = path.join(root, 'does-not-exist.json');
      } else if (kind === 'missing-dir') {
        target = path.join(root, 'missing-dir', 'auth.json');
      } else {
        const regularBlocker = path.join(root, 'not-a-dir');
        await writeFile(regularBlocker, 'plain');
        target = path.join(regularBlocker, 'auth.json');
      }
      await symlink(target, system, 'file');

      expect(captureCodexAuthFile(system, system)).toBeNull();
      const direct = createAuthActions(managed, system);
      expect((await direct.actions.check()).localExists).toBe(false);
      await expect(direct.actions.sync()).rejects.toThrow('SSH_AGENT_NOT_INSTALLED');
      expect(direct.publish).not.toHaveBeenCalled();

      await symlink(system, managed, 'file');
      expect(captureCodexAuthFile(managed, system)).toBeNull();
      const twoHop = createAuthActions(managed, system);
      expect((await twoHop.actions.check()).localExists).toBe(false);
      await expect(twoHop.actions.sync()).rejects.toThrow('SSH_AGENT_NOT_INSTALLED');
      expect(twoHop.publish).not.toHaveBeenCalled();
    },
  );

  it('rejects symlinks to directories, non-regular files, cycles, and mismatched managed targets with PRECONDITION_FAILED', async () => {
    const root = await makeRoot();
    const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
    const system = path.join(root, 'home', '.codex', 'auth.json');
    const targetDir = path.join(root, 'target-dir');
    await Promise.all([
      mkdir(path.dirname(managed), { recursive: true }),
      mkdir(path.dirname(system), { recursive: true }),
      mkdir(targetDir, { recursive: true }),
    ]);

    await symlink(targetDir, system, 'dir');
    expect(() => captureCodexAuthFile(system, system)).toThrow('PRECONDITION_FAILED');
    await symlink(system, managed, 'file');
    expect(() => captureCodexAuthFile(managed, system)).toThrow('PRECONDITION_FAILED');

    await rm(managed);
    await rm(system);
    await mkdir(system);
    expect(() => captureCodexAuthFile(system, system)).toThrow('PRECONDITION_FAILED');
    await rm(system, { recursive: true });

    if (process.platform !== 'win32') {
      const fifoPath = path.join(root, 'auth.fifo');
      await execFileAsync('mkfifo', [fifoPath]);
      await symlink(fifoPath, system, 'file');
      expect(() => captureCodexAuthFile(system, system)).toThrow('PRECONDITION_FAILED');
      await rm(system);
      await rm(fifoPath);
    }

    const loopPeer = path.join(root, 'loop-peer.json');
    await symlink(loopPeer, system, 'file');
    await symlink(system, loopPeer, 'file');
    expect(() => captureCodexAuthFile(system, system)).toThrow('PRECONDITION_FAILED');
    await rm(system);
    await rm(loopPeer);

    const real = path.join(root, 'real.json');
    const other = path.join(root, 'other.json');
    await writeFile(real, 'real-payload');
    await writeFile(other, 'other-payload');
    await symlink(real, system, 'file');
    await symlink(other, managed, 'file');
    expect(() => captureCodexAuthFile(managed, system)).toThrow('PRECONDITION_FAILED');

    await rm(managed);
    await symlink(path.join(root, 'unrelated-missing.json'), managed, 'file');
    expect(() => captureCodexAuthFile(managed, system)).toThrow('PRECONDITION_FAILED');
  });

  it.each([
    'retarget-managed',
    'replace-managed-same-target',
    'delete-managed',
    'retarget-system',
    'replace-system-same-target',
    'replace-system-with-regular-file',
    'delete-system',
    'retarget-intermediate',
    'replace-intermediate-same-target',
    'delete-intermediate',
    'replace-managed-parent',
    'replace-system-parent',
    'replace-intermediate-parent',
    'replace-target-parent',
    'modify-target',
    'swap-target',
    'delete-target',
  ] as const)(
    'rejects TOCTOU mutation (%s) across the pinned symlink chain with PRECONDITION_FAILED',
    async mutation => {
      const root = await makeRoot();
      const managedDir = path.join(root, 'user-data', 'codex-home');
      const systemDir = path.join(root, 'home', '.codex');
      const midDir = path.join(root, 'mid-dir');
      const realDir = path.join(root, 'real-dir');
      const managed = path.join(managedDir, 'auth.json');
      const system = path.join(systemDir, 'auth.json');
      const mid = path.join(midDir, 'mid.json');
      const real = path.join(realDir, 'auth-real.json');
      const decoy = path.join(root, 'decoy.json');
      await Promise.all([
        mkdir(managedDir, { recursive: true }),
        mkdir(systemDir, { recursive: true }),
        mkdir(midDir, { recursive: true }),
        mkdir(realDir, { recursive: true }),
      ]);
      const originalPayload = '{"tokens":{"access_token":"dummy-original"}}';
      await writeFile(real, originalPayload);
      await writeFile(decoy, '{"tokens":{"access_token":"dummy-decoy"}}');
      await symlink(real, mid, 'file');
      await symlink(mid, system, 'file');
      await symlink(system, managed, 'file');

      const mutate = async () => {
        switch (mutation) {
          case 'retarget-managed':
            await rm(managed);
            await symlink(decoy, managed, 'file');
            break;
          case 'replace-managed-same-target':
            await rename(managed, managed + '.old');
            await symlink(system, managed, 'file');
            break;
          case 'delete-managed':
            await rm(managed);
            break;
          case 'retarget-system':
            await rm(system);
            await symlink(decoy, system, 'file');
            break;
          case 'replace-system-same-target':
            await rename(system, system + '.old');
            await symlink(mid, system, 'file');
            break;
          case 'replace-system-with-regular-file':
            await rm(system);
            await writeFile(system, originalPayload);
            break;
          case 'delete-system':
            await rm(system);
            break;
          case 'retarget-intermediate':
            await rm(mid);
            await symlink(decoy, mid, 'file');
            break;
          case 'replace-intermediate-same-target':
            await rename(mid, mid + '.old');
            await symlink(real, mid, 'file');
            break;
          case 'delete-intermediate':
            await rm(mid);
            break;
          case 'replace-managed-parent':
            await rename(managedDir, managedDir + '.old');
            await mkdir(managedDir);
            await symlink(system, managed, 'file');
            break;
          case 'replace-system-parent':
            await rename(systemDir, systemDir + '.old');
            await mkdir(systemDir);
            await symlink(mid, system, 'file');
            break;
          case 'replace-intermediate-parent':
            await rename(midDir, midDir + '.old');
            await mkdir(midDir);
            await symlink(real, mid, 'file');
            break;
          case 'replace-target-parent':
            await rename(realDir, realDir + '.old');
            await mkdir(realDir);
            await writeFile(real, originalPayload);
            break;
          case 'modify-target':
            await writeFile(real, '{"tokens":{"access_token":"dummy-modified-content"}}');
            break;
          case 'swap-target':
            await rename(real, real + '.old');
            await writeFile(real, originalPayload);
            break;
          case 'delete-target':
            await rm(real);
            break;
        }
      };

      let mutated = false;
      const { actions, publish, restart } = createAuthActions(managed, system, {
        async afterSelect() {
          if (!mutated) {
            mutated = true;
            await mutate();
          }
        },
      });

      await expect(actions.sync()).rejects.toThrow('PRECONDITION_FAILED');
      expect(mutated).toBe(true);
      expect(publish).not.toHaveBeenCalled();
      expect(restart).not.toHaveBeenCalled();
    },
  );

  it('rejects TOCTOU retarget/delete of direct system -> real symlink during check and sync', async () => {
    for (const action of ['retarget', 'delete'] as const) {
      const root = await makeRoot();
      const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
      const system = path.join(root, 'home', '.codex', 'auth.json');
      const real = path.join(root, 'real', 'auth.json');
      const decoy = path.join(root, 'decoy.json');
      await Promise.all([
        mkdir(path.dirname(system), { recursive: true }),
        mkdir(path.dirname(real), { recursive: true }),
      ]);
      await writeFile(real, 'real-direct');
      await writeFile(decoy, 'decoy-direct');
      await symlink(real, system, 'file');

      let mutated = false;
      const { actions, publish, restart } = createAuthActions(managed, system, {
        async afterSelect() {
          mutated = true;
          await rm(system);
          if (action === 'retarget') await symlink(decoy, system, 'file');
        },
      });

      await expect(actions.sync()).rejects.toThrow('PRECONDITION_FAILED');
      expect(mutated).toBe(true);
      expect(publish).not.toHaveBeenCalled();
      expect(restart).not.toHaveBeenCalled();
    }
  });

  it('rejects post-select retarget of system symlink even when managed links directly to real target', async () => {
    const root = await makeRoot();
    const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
    const system = path.join(root, 'home', '.codex', 'auth.json');
    const real = path.join(root, 'real', 'auth.json');
    const decoy = path.join(root, 'decoy.json');
    await Promise.all([
      mkdir(path.dirname(managed), { recursive: true }),
      mkdir(path.dirname(system), { recursive: true }),
      mkdir(path.dirname(real), { recursive: true }),
    ]);
    await writeFile(real, 'shared-real');
    await writeFile(decoy, 'decoy');
    await symlink(real, system, 'file');
    await symlink(real, managed, 'file');

    let mutated = false;
    const { actions, publish, restart } = createAuthActions(managed, system, {
      async afterSelect() {
        mutated = true;
        await rm(system);
        await symlink(decoy, system, 'file');
      },
    });
    await expect(actions.check()).rejects.toThrow('PRECONDITION_FAILED');
    expect(mutated).toBe(true);
    expect(publish).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
  });

  it('rejects post-select replacement of a symlinked target directory in the chain', async () => {
    const root = await makeRoot();
    const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
    const system = path.join(root, 'home', '.codex', 'auth.json');
    const realDir = path.join(root, 'real-dir');
    const symDir = path.join(root, 'sym-dir');
    const real = path.join(realDir, 'auth.json');
    await Promise.all([
      mkdir(path.dirname(managed), { recursive: true }),
      mkdir(path.dirname(system), { recursive: true }),
      mkdir(realDir, { recursive: true }),
    ]);
    await writeFile(real, 'via-sym-dir');
    await symlink(realDir, symDir, 'dir');
    await symlink(path.join(symDir, 'auth.json'), system, 'file');
    await symlink(system, managed, 'file');

    let mutated = false;
    const { actions, publish, restart } = createAuthActions(managed, system, {
      async afterSelect() {
        mutated = true;
        await rename(symDir, symDir + '.old');
        await symlink(realDir, symDir, 'dir');
      },
    });
    await expect(actions.sync()).rejects.toThrow('PRECONDITION_FAILED');
    expect(mutated).toBe(true);
    expect(publish).not.toHaveBeenCalled();
    expect(restart).not.toHaveBeenCalled();
  });

  it('preserves regular file, hardlink, and strict captureSshLocalFile behavior', async () => {
    const root = await makeRoot();
    const managed = path.join(root, 'user-data', 'codex-home', 'auth.json');
    const system = path.join(root, 'home', '.codex', 'auth.json');
    await Promise.all([
      mkdir(path.dirname(managed), { recursive: true }),
      mkdir(path.dirname(system), { recursive: true }),
    ]);

    await writeFile(managed, 'standalone-managed');
    await symlink(path.join(root, 'missing.json'), system, 'file');
    const standalone = createAuthActions(managed, system);
    expect((await standalone.actions.sync()).ok).toBe(true);
    expect(standalone.publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'standalone-managed');

    await rm(managed);
    await rm(system);
    await writeFile(system, 'shared-hardlink');
    await link(system, managed);
    const hardlinked = createAuthActions(managed, system);
    expect((await hardlinked.actions.sync()).ok).toBe(true);
    expect(hardlinked.publish).toHaveBeenCalledExactlyOnceWith(expect.anything(), 'shared-hardlink');

    const unrelated = path.join(root, 'unrelated.json');
    await writeFile(unrelated, 'unrelated-secret');
    await rm(managed);
    await link(unrelated, managed);
    expect(() => captureCodexAuthFile(managed, system)).toThrow('PRECONDITION_FAILED');

    const sshKeyReal = path.join(root, 'id_ed25519_real');
    const sshKeySymlink = path.join(root, 'id_ed25519_sym');
    const sshKeyHardlink = path.join(root, 'id_ed25519_hard');
    await writeFile(sshKeyReal, 'inert-ssh-key');
    await symlink(sshKeyReal, sshKeySymlink, 'file');
    expect(() => captureSshLocalFile(sshKeySymlink)).toThrow('PRECONDITION_FAILED');
    await link(sshKeyReal, sshKeyHardlink);
    expect(() => captureSshLocalFile(sshKeyHardlink)).toThrow('PRECONDITION_FAILED');
  });
});
