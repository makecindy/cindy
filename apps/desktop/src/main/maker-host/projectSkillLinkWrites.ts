import { constants, lstatSync, readlinkSync, symlinkSync, unlinkSync, promises as fs } from 'node:fs';
import path from 'node:path';
import { assertProjectRoot, captureProjectRoot, type ProjectRootIdentity } from '@cindy/maker-core/at-resources';

export async function projectSkillLinkWrites(root: ProjectRootIdentity, check: () => void) {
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
  async function ensureParent(dir: string): Promise<void> {
    if (!parents.has(dir)) throw changed();
    if (parents.get(dir)) return verify(dir);
    const parent = path.dirname(dir);
    await ensureParent(parent);
    await fs.mkdir(dir);
    const created = await fs.lstat(dir, { bigint: true });
    await verify(parent);
    const identity = await captureProjectRoot(dir);
    if (!created.isDirectory() || created.dev + ':' + created.ino !== identity.ancestors.at(-1)) throw changed();
    parents.set(dir, identity);
    await verify(dir);
  }
  async function withParent<T>(file: string, create: boolean, operation: (name: string, verifyParent: () => Promise<void>) => Promise<T>) {
    const dir = path.dirname(file);
    if (create) await ensureParent(dir);
    else await verify(dir);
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
      return withParent(file, true, async (name, verifyParent) => {
        assertSource();
        try {
          symlinkSync(target, name, process.platform === 'win32' ? 'junction' : 'dir');
        } catch (error) {
          const err = error as NodeJS.ErrnoException;
          if (err.code !== 'EACCES' && err.code !== 'EPERM' && err.code !== 'EROFS') throw error;
          await verifyParent();
          assertSource();
          return err.message;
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
      return withParent(file, false, async (name, verifyParent) => {
        if (!stillManaged(name)) return false;
        await fs.unlink(name);
        await verifyParent();
        return true;
      });
    },
  };
}

export type ProjectSkillLinkWrites = Awaited<ReturnType<typeof projectSkillLinkWrites>>;
