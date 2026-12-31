import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import type { TestContext } from 'node:test';

export async function installDevRenumbering(t: TestContext, root: string) {
  const rootStat = fs.lstatSync(root, { bigint: true });
  const realDev = rootStat.dev;
  const origStatSync = fs.statSync;
  let shift = 0n;

  const translatePath = (value: unknown): unknown => {
    if (shift === 0n || process.platform !== 'darwin') return value;
    const shiftedPrefix = `/.vol/${realDev + shift}/`;
    const realPrefix = `/.vol/${realDev}/`;
    if (typeof value === 'string' && value.startsWith(shiftedPrefix)) {
      return realPrefix + value.slice(shiftedPrefix.length);
    }
    if (Buffer.isBuffer(value)) {
      const text = value.toString('utf8');
      if (text.startsWith(shiftedPrefix)) {
        return Buffer.from(realPrefix + text.slice(shiftedPrefix.length), 'utf8');
      }
    }
    return value;
  };

  const rewriteStat = <T>(stat: T): T => {
    if (shift === 0n || !stat || typeof stat !== 'object' || !('dev' in stat)) return stat;
    const entry = stat as { dev: bigint | number };
    if (BigInt(entry.dev) !== realDev) return stat;
    entry.dev = typeof entry.dev === 'bigint' ? realDev + shift : Number(realDev + shift);
    return stat;
  };

  const handle = await fs.promises.open(root);
  const fileHandleProto = Object.getPrototypeOf(handle) as object;
  await handle.close();

  const originals: Array<[object, string, unknown]> = [];
  const patch = (owner: object, name: string, wrap: (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown) => {
    const orig = Reflect.get(owner, name) as (...args: unknown[]) => unknown;
    originals.push([owner, name, orig]);
    Reflect.set(owner, name, wrap(orig));
  };

  for (const [owner, name] of [[fs, 'lstatSync'], [fs, 'statSync']] as Array<[object, string]>) {
    patch(owner, name, orig => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return rewriteStat(Reflect.apply(orig, this, args));
    });
  }
  patch(fs, 'fstatSync', orig => function (this: unknown, ...args: unknown[]) {
    return rewriteStat(Reflect.apply(orig, this, args));
  });
  for (const [owner, name] of [[fs.promises, 'lstat'], [fs.promises, 'stat']] as Array<[object, string]>) {
    patch(owner, name, orig => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return Promise.resolve(Reflect.apply(orig, this, args)).then(rewriteStat);
    });
  }
  patch(fileHandleProto, 'stat', orig => function (this: unknown, ...args: unknown[]) {
    return Promise.resolve(Reflect.apply(orig, this, args)).then(rewriteStat);
  });

  const origRealpath = fs.realpathSync;
  const origRealpathNative = fs.realpathSync.native;
  originals.push([fs, 'realpathSync', origRealpath]);
  const wrappedRealpath = Object.assign(
    function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      return Reflect.apply(origRealpath, this, args);
    },
    {
      native(this: unknown, ...args: unknown[]) {
        if (args.length > 0) args[0] = translatePath(args[0]);
        return Reflect.apply(origRealpathNative, this, args);
      },
    },
  );
  Reflect.set(fs, 'realpathSync', wrappedRealpath);

  for (const [owner, name] of [
    [fs, 'openSync'], [fs, 'mkdirSync'], [fs, 'readdirSync'], [fs, 'unlinkSync'], [fs, 'rmSync'],
    [fs, 'renameSync'], [fs, 'linkSync'],
    [fs.promises, 'open'], [fs.promises, 'mkdir'], [fs.promises, 'readdir'], [fs.promises, 'unlink'], [fs.promises, 'rm'], [fs.promises, 'rename'],
  ] as Array<[object, string]>) {
    patch(owner, name, orig => function (this: unknown, ...args: unknown[]) {
      if (args.length > 0) args[0] = translatePath(args[0]);
      if ((name === 'renameSync' || name === 'linkSync' || name === 'rename') && args.length > 1) args[1] = translatePath(args[1]);
      return Reflect.apply(orig, this, args);
    });
  }
  syncBuiltinESMExports();

  t.after(() => {
    for (const [owner, name, orig] of originals.reverse()) Reflect.set(owner, name, orig);
    syncBuiltinESMExports();
  });

  const kernelVolResolves = (candidateDev: bigint) => {
    if (process.platform !== 'darwin') return false;
    try {
      return origStatSync(`/.vol/${candidateDev}/${rootStat.ino}`, { throwIfNoEntry: false }) !== undefined;
    } catch {
      return false;
    }
  };

  return {
    bump(files: readonly string[] = []) {
      const before = files.map(file => fs.lstatSync(file, { bigint: true }));
      for (let attempt = 0; attempt < 64; attempt++) {
        shift += 1024n;
        if (!kernelVolResolves(realDev + shift)) break;
      }
      assert.equal(kernelVolResolves(realDev + shift), false, 'simulated st_dev must not resolve in kernel /.vol');
      for (const [index, file] of files.entries()) {
        const after = fs.lstatSync(file, { bigint: true });
        assert.notEqual(after.dev, before[index]!.dev);
        assert.deepEqual([after.ino, after.birthtimeNs], [before[index]!.ino, before[index]!.birthtimeNs]);
      }
    },
  };
}
