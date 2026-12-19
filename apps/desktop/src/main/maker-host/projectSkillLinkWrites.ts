import { constants, lstatSync, readlinkSync, symlinkSync, unlinkSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { assertProjectRoot, captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';

import { createLogger } from '../logger.js';
import { getWslDiscoveryService } from '../wsl/wslDiscoveryCore.js';
import { createWslExecTransport, type WslExecTransport } from '../wsl/wslExecTransportCore.js';
import { isWslNativeFsEnabled } from '../wsl/wslFileOpsCore.js';
import { parseWslUncPath, type ParsedWslPath } from '../wsl/wslPathCore.js';
import {
  createWslSkillSymlink,
  rollbackWslSkillSymlink,
  verifyWslSkillSymlink,
  type WslSkillLinkResult,
  type WslSkillRollbackResult,
} from '../wsl/wslSkillLinkCore.js';

const log = createLogger('maker-host/projectSkillLinkWrites');

export interface ProjectSkillLinkWritesOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly parseWslRoot?: (canonical: string) => ParsedWslPath | null;
  readonly createWslSymlink?: (input: {
    rootUnc: string;
    linkUnc: string;
    targetUnc: string;
  }) => Promise<WslSkillLinkResult>;
  readonly verifyWslSymlink?: (input: {
    rootUnc: string;
    linkUnc: string;
    expectedDev: string;
    expectedIno: string;
    expectedReadlink: string;
  }) => Promise<boolean>;
  readonly rollbackWslSymlink?: (input: {
    rootUnc: string;
    linkUnc: string;
    expectedDev: string;
    expectedIno: string;
    expectedReadlink: string;
  }) => Promise<WslSkillRollbackResult>;
  readonly onRollbackUnsafe?: (result: WslSkillRollbackResult) => void;
}

async function defaultGetWsl2Transport(distro: string): Promise<WslExecTransport | null> {
  const readiness = await getWslDiscoveryService().checkDistro(distro);
  if (!readiness.ok) return null;
  return createWslExecTransport(readiness.distro.name);
}

async function verifyWriteDenial(error: unknown, verifyDirectory: () => Promise<void>): Promise<string> {
  const err = error as NodeJS.ErrnoException;
  if (err.code !== 'EACCES' && err.code !== 'EPERM' && err.code !== 'EROFS') throw error;
  await verifyDirectory();
  return err.message;
}

export async function projectSkillLinkWrites(
  root: ProjectRootIdentity,
  check: () => void,
  options: ProjectSkillLinkWritesOptions = {},
) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const parseWslRoot = options.parseWslRoot ?? parseWslUncPath;
  const resolveActiveWslRoot = (): ParsedWslPath | null =>
    isWslNativeFsEnabled(env, platform) ? parseWslRoot(root.canonical) : null;
  const runWslSymlink =
    options.createWslSymlink ??
    ((input: { rootUnc: string; linkUnc: string; targetUnc: string }) =>
      createWslSkillSymlink({ ...input, getTransport: defaultGetWsl2Transport }));
  const runWslVerify =
    options.verifyWslSymlink ??
    ((input: {
      rootUnc: string;
      linkUnc: string;
      expectedDev: string;
      expectedIno: string;
      expectedReadlink: string;
    }) => verifyWslSkillSymlink({ ...input, getTransport: defaultGetWsl2Transport }));
  const runWslRollback =
    options.rollbackWslSymlink ??
    ((input: {
      rootUnc: string;
      linkUnc: string;
      expectedDev: string;
      expectedIno: string;
      expectedReadlink: string;
    }) => rollbackWslSkillSymlink({ ...input, getTransport: defaultGetWsl2Transport }));
  const parents = new Map<string, ProjectRootIdentity | null>([[root.canonical, root]]);
  for (const adapter of ['.agents', '.claude']) {
    for (const dir of [path.join(root.canonical, adapter), path.join(root.canonical, adapter, 'skills')]) {
      parents.set(dir, await captureProjectRoot(dir).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      }));
    }
  }
  const changed = () => new Error('Project skill directory changed');
  async function verify(dir: string) {
    const expected = parents.get(dir);
    if (!expected) throw changed();
    await assertProjectRoot(root);
    await assertProjectRoot(expected);
    check();
  }
  async function ensureParent(dir: string): Promise<string | undefined> {
    if (!parents.has(dir)) throw changed();
    if (parents.get(dir)) {
      await verify(dir);
      return;
    }
    const parent = path.dirname(dir);
    const parentWarning = await ensureParent(parent);
    if (parentWarning !== undefined) return parentWarning;
    try {
      await fs.mkdir(dir);
    } catch (error) {
      return verifyWriteDenial(error, () => verify(parent));
    }
    const created = await fs.lstat(dir, { bigint: true });
    await verify(parent);
    const identity = await captureProjectRoot(dir);
    if (!created.isDirectory() || created.dev + ':' + created.ino !== identity.ancestors.at(-1)) throw changed();
    parents.set(dir, identity);
    await verify(dir);
  }
  async function withParent<T>(file: string, operation: (name: string, verifyParent: () => Promise<void>) => Promise<T>) {
    const dir = path.dirname(file);
    const expected = parents.get(dir)!;
    const fd = process.platform === 'win32' ? undefined : await fs.open(dir,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try {
      if (fd) {
        const stat = await fd.stat({ bigint: true });
        if (stat.dev + ':' + stat.ino !== expected.ancestors.at(-1)) throw changed();
      }
      const name = fd && process.platform === 'linux' ? path.join('/proc/self/fd', String(fd.fd), path.basename(file)) : file;
      await verify(dir);
      return await operation(name, () => verify(dir));
    } finally {
      await fd?.close();
    }
  }
  return {
    async create(file: string, target: string, assertSource: () => void) {
      const parentWarning = await ensureParent(path.dirname(file));
      if (parentWarning !== undefined) {
        assertSource();
        return parentWarning;
      }
      return withParent(file, async (name, verifyParent) => {
        assertSource();
        const activeWslRoot = resolveActiveWslRoot();
        if (activeWslRoot) {
          const wslResult = await runWslSymlink({
            rootUnc: root.canonical,
            linkUnc: file,
            targetUnc: target,
          });
          if (!wslResult.ok) {
            if (wslResult.code === 'WSL_SKILL_LINK_BOUNDARY') throw changed();
            if (
              wslResult.code === 'WSL_SKILL_LINK_DENIED' ||
              wslResult.code === 'WSL_SKILL_LINK_UNAVAILABLE'
            ) {
              await verifyParent();
              assertSource();
              return wslResult.message;
            }
            throw new Error(wslResult.message);
          }
          const verifyInput = {
            rootUnc: root.canonical,
            linkUnc: file,
            expectedDev: wslResult.dev,
            expectedIno: wslResult.ino,
            expectedReadlink: wslResult.relativeTarget,
          };
          try {
            await verifyParent();
            if (!(await runWslVerify(verifyInput))) throw changed();
            assertSource();
          } catch (error) {
            const rollback = await runWslRollback(verifyInput).catch(
              (rollbackError): WslSkillRollbackResult => ({
                ok: false,
                status: 'failed',
                removed: false,
                message:
                  rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
              }),
            );
            if (!rollback.ok) {
              options.onRollbackUnsafe?.(rollback);
              log.warn('wsl skill symlink rollback could not safely remove entry', {
                linkPath: file,
                status: rollback.status,
                restored: rollback.restored,
                quarantinePath: rollback.quarantinePath,
                quarantineUnc: rollback.quarantineUnc,
                message: rollback.message,
              });
            }
            throw error;
          }
          return;
        }
        try {
          symlinkSync(target, name, process.platform === 'win32' ? 'junction' : 'dir');
        } catch (error) {
          const warning = await verifyWriteDenial(error, verifyParent);
          assertSource();
          return warning;
        }
        const created = lstatSync(name, { bigint: true });
        const matches = () => {
          const now = lstatSync(name, { bigint: true });
          return created.isSymbolicLink() && now.isSymbolicLink() && created.ino !== 0n
            && now.dev === created.dev && now.ino === created.ino && now.birthtimeNs === created.birthtimeNs
            && path.normalize(readlinkSync(name)) === path.normalize(target);
        };
        try {
          await verifyParent();
          if (!matches()) throw changed();
          assertSource();
        } catch (error) {
          try {
            if (matches()) unlinkSync(name);
          } catch (cleanupError) {
            if ((cleanupError as NodeJS.ErrnoException).code !== 'ENOENT') throw cleanupError;
          }
          throw error;
        }
      });
    },
    async remove(file: string, stillManaged: (file: string) => boolean) {
      await verify(path.dirname(file));
      return withParent(file, async (name, verifyParent) => {
        if (!stillManaged(name)) return false;
        try {
          await fs.unlink(name);
        } catch (error) {
          return verifyWriteDenial(error, verifyParent);
        }
        await verifyParent();
        return true;
      });
    },
  };
}

export type ProjectSkillLinkWrites = Awaited<ReturnType<typeof projectSkillLinkWrites>>;
