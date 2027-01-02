import crypto from 'node:crypto';
import nativeFs, { type BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { resolveApprovedUserDataRoot } from '../../../desktop/src/main/utils/approvedUserDataRoot.js';
import { pinDirectory, publishPinnedSibling, replacePinnedSibling } from '../../../desktop/src/main/utils/pinnedDirectory.js';

export interface AsyncJsonSettings<T> {
  read(): Promise<T>;
  update<R>(change: (current: T) => { next: T; result: R }, assertCurrent?: () => void): Promise<R>;
  createIfMissing(value: T, assertCurrent: () => void): Promise<boolean>;
  idle(): Promise<void>;
  reset(assertCurrent?: () => void, validateCurrent?: (value: T) => void): Promise<void>;
}

const RETRYABLE_RENAME = new Set(['EPERM', 'EACCES', 'EBUSY']);
const SAFE_ERROR_CODE = /^[A-Z][A-Z0-9_]{0,63}$/;

function errorCodeOf(error: unknown): string {
  if (error instanceof SyntaxError) return 'INVALID_JSON';
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && SAFE_ERROR_CODE.test(code) ? code : 'UNKNOWN_ERROR';
}

function sameFile(left: BigIntStats | undefined, right: BigIntStats) {
  return left?.dev === right.dev && right.ino !== 0n && left.ino === right.ino;
}

function inspect(file: string) {
  return nativeFs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
}

function changed(): never {
  throw Object.assign(new Error('Settings directory or file changed'), { code: 'PRECONDITION_FAILED' });
}

function bindDirectory(file: string, assertCurrent?: () => void) {
  assertCurrent?.();
  const directory = path.dirname(file);
  const missing: string[] = [];
  let logical = directory;
  while (!inspect(logical)) {
    const parent = path.dirname(logical);
    if (parent === logical) changed();
    missing.unshift(path.basename(logical));
    logical = parent;
  }
  let pin = pinDirectory(logical, logical, { allowChildChanges: true });
  const check = () => {
    assertCurrent?.();
    const resolution = resolveApprovedUserDataRoot(logical);
    if (resolution.status === 'invalidated' || resolution.status === 'missing') changed();
    const current = resolution.status === 'approved' ? resolution.physicalStat : inspect(logical);
    if (!sameFile(current, pin.stat)) changed();
  };
  const descend = (segment: string) => {
    const next = path.join(logical, segment);
    const childPin = pinDirectory(logical, next, { allowChildChanges: true });
    pin.close();
    pin = childPin;
    logical = next;
    missing.shift();
  };
  return {
    check,
    close: () => pin.close(),
    async prepare() {
      check();
      if (!missing.length) await fs.mkdir(pin.path, { recursive: true });
      while (missing.length) {
        const segment = missing[0]!;
        check();
        const child = path.join(pin.path, segment);
        await fs.mkdir(child, { recursive: true });
        check();
        descend(segment);
      }
      check();
      return path.join(pin.path, path.basename(file));
    },
    existingFile() {
      check();
      while (missing.length) {
        const segment = missing[0]!;
        if (!inspect(path.join(pin.path, segment))) return undefined;
        descend(segment);
        check();
      }
      return path.join(pin.path, path.basename(file));
    },
  };
}

async function stageFile(file: string, contents: string, check: () => void, exclusive: boolean) {
  const temporary = file + '.' + crypto.randomUUID() + '.tmp';
  check();
  const handle = await fs.open(temporary, 'wx', 0o600);
  let identity: BigIntStats | undefined;
  try {
    try {
      identity = nativeFs.fstatSync(handle.fd, { bigint: true });
      check();
      if (!sameFile(inspect(temporary), identity) || identity.nlink !== 1n) changed();
      await fs.writeFile(handle, contents, 'utf8');
    } finally { await handle.close(); }
    for (let attempt = 0; ; attempt++) {
      check();
      const current = inspect(temporary);
      if (!sameFile(current, identity) || current?.nlink !== 1n) changed();
      try {
        if (exclusive) await publishPinnedSibling(temporary, file, identity.ino);
        else await replacePinnedSibling(temporary, file, identity.ino, false);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? '';
        if (exclusive && code === 'EEXIST') return false;
        if (process.platform !== 'win32' || !RETRYABLE_RENAME.has(code) || attempt >= 4) throw error;
        await delay(25 * 2 ** attempt);
      }
    }
  } finally {
    if (identity && sameFile(inspect(temporary), identity)) nativeFs.unlinkSync(temporary);
  }
}

export function createAsyncJsonSettings<T>(options: {
  filePath(): string;
  defaults(): T;
  normalize(raw: unknown): T;
  log: { warn(message: string, meta?: unknown): void };
  label: string;
}): AsyncJsonSettings<T> {
  let tail: Promise<unknown> = Promise.resolve();
  const inOrder = <R>(task: () => Promise<R>): Promise<R> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
  const load = async (file: string): Promise<T> => {
    let text: string;
    try {
      text = await fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return options.defaults();
      throw error;
    }
    try {
      return options.normalize(JSON.parse(text));
    } catch (error) {
      options.log.warn(`${options.label} is unreadable; using defaults`, { errorCode: errorCodeOf(error) });
      return options.defaults();
    }
  };
  const write = async <R>(assertCurrent: (() => void) | undefined, action: (dir: ReturnType<typeof bindDirectory>) => Promise<R>) => {
    const dir = bindDirectory(options.filePath(), assertCurrent);
    try { return await inOrder(() => action(dir)); } finally { dir.close(); }
  };
  return {
    read: () => inOrder(() => load(options.filePath())),
    update: (change, assertCurrent) => write(assertCurrent, async dir => {
      const file = await dir.prepare();
      const current = await load(file);
      dir.check();
      const { next, result } = change(current);
      await stageFile(file, `${JSON.stringify(next, null, 2)}\n`, dir.check, false);
      return result;
    }),
    createIfMissing: (value, assertCurrent) => write(assertCurrent, async dir => {
      const existing = dir.existingFile();
      if (existing && inspect(existing)) return false;
      const file = await dir.prepare();
      return stageFile(file, `${JSON.stringify(value, null, 2)}\n`, dir.check, true);
    }),
    async idle() {
      for (let settled = tail; ; settled = tail) {
        await settled;
        if (settled === tail) return;
      }
    },
    reset: (assertCurrent, validateCurrent) => write(assertCurrent, async dir => {
      const file = dir.existingFile();
      if (validateCurrent) validateCurrent(file ? await load(file) : options.defaults());
      dir.check();
      if (file) await fs.rm(file, { force: true });
    }),
  };
}
