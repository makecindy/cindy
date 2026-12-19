import fs, { type BigIntStats } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolveApprovedUserDataRoot } from '../utils/approvedUserDataRoot.js';
import { pinDirectory, replacePinnedSibling } from '../utils/pinnedDirectory.js';
import { createIconSlotCodec, ICON_SLOT_LIMIT, iconDigest } from './iconCacheSlotCore.js';

type Check = () => void;
export interface IconDirectoryWriter {
  runExclusive<T>(operation: () => T): Promise<T>;
}
const transactionName = /^txn-([a-f0-9-]{36})\.journal$/;
function changed(): never { throw new Error('Icon cache identity changed'); }
function same(a: BigIntStats, b: BigIntStats) {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino;
}
function lookupEntry(name: string) {
  return fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
}
function ordinary(value: BigIntStats) {
  return value.isFile() && value.ino !== 0n && value.nlink === 1n;
}
function read(name: string, limit: number) {
  const before = lookupEntry(name);
  if (!before) return null;
  if (!ordinary(before) || before.size > BigInt(limit)) changed();
  const fd = fs.openSync(name, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!ordinary(opened) || !same(before, opened) || opened.size !== before.size) changed();
    const bytes = Buffer.alloc(Number(opened.size));
    for (let offset = 0; offset < bytes.length;) {
      const n = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
      if (!n) changed();
      offset += n;
    }
    const after = fs.fstatSync(fd, { bigint: true });
    const current = lookupEntry(name);
    if (!current || !same(current, after) || !ordinary(after) || opened.ctimeNs !== after.ctimeNs) changed();
    return { bytes, stat: after };
  } finally { fs.closeSync(fd); }
}
function identity(file: BigIntStats) {
  return [String(file.dev), String(file.ino), String(file.birthtimeNs)].join('/');
}

export function createIconCacheTransactions(options: {
  profile: string;
  directory: string;
  owner: string;
  secret: Uint8Array;
  writer?: IconDirectoryWriter;
}) {
  const codec = createIconSlotCodec(options.owner, options.secret);
  const { profile, directory } = options;
  if (!path.isAbsolute(profile) || !path.isAbsolute(directory) || path.resolve(profile) === path.resolve(directory)) changed();
  const root = pinDirectory(profile, profile, { allowChildChanges: true });
  const parent = (() => {
    try { return pinDirectory(profile, directory); }
    catch (error) { root.close(); throw error; }
  })();
  let closed = false;

  function check() {
    if (closed) changed();
    const resolution = resolveApprovedUserDataRoot(profile);
    if (resolution.status === 'invalidated' || resolution.status === 'missing') changed();
    const liveRoot = resolution.status === 'approved' ? resolution.physicalStat : lookupEntry(profile);
    if (!liveRoot || !same(liveRoot, root.stat)) changed();
    const live = pinDirectory(profile, directory);
    try { if (!same(live.stat, parent.stat)) changed(); }
    finally { live.close(); }
  }
  function child(name: string) { return path.join(parent.path, name); }
  function syncDirectory() {
    const fd = fs.openSync(parent.path, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }
  async function exclusive<T>(assertCurrent: Check, run: (guard: Check) => T): Promise<T> {
    if (!options.writer || (process.platform !== 'linux' && process.platform !== 'darwin')) {
      throw new Error('Private icon cache writer unavailable');
    }
    return options.writer.runExclusive(() => {
      const guard = () => {
        assertCurrent();
        check();
        const folder = fs.statSync(parent.path, { bigint: true });
        if (folder.uid !== BigInt(process.getuid!()) || (folder.mode & 0o077n) !== 0n) changed();
      };
      guard();
      return run(guard);
    });
  }

  function deleteMatching(name: string, previous: BigIntStats, guard: Check) {
    guard();
    const current = lookupEntry(name);
    if (!current || !ordinary(current) || !same(current, previous) || current.ctimeNs !== previous.ctimeNs) changed();
    fs.unlinkSync(name);
  }
  function recoverOne(name: string, guard: Check) {
    const match = transactionName.exec(name);
    if (!match) return;
    const journal = child(name);
    const logFile = lookupEntry(journal);
    if (!logFile || !ordinary(logFile) || logFile.size > 2048n) return;
    const record = read(journal, 2048);
    if (!record) return;
    const lines = record.bytes.toString().split('\n');
    const intent = codec.readRecord(lines[0]);
    if (!intent || intent.length !== 3 || intent[0] !== match[1] || !/^[a-f0-9]{64}$/.test(intent[2])) return;
    const temp = child(match[1] + '.tmp');
    const found = lookupEntry(temp);
    if (found) {
      if (!ordinary(found) || found.size > BigInt(ICON_SLOT_LIMIT)) return;
      const proof = lines[1] && codec.readRecord(lines[1]);
      if (!proof || proof.length !== 3 || proof[0] !== match[1] || proof[1] !== intent[2]) return;
      const candidate = read(temp, ICON_SLOT_LIMIT);
      if (!candidate || proof[2] !== identity(candidate.stat) || iconDigest(candidate.bytes) !== intent[2] ||
          !codec.open(intent[1], candidate.bytes)) return;
      deleteMatching(temp, candidate.stat, guard);
      syncDirectory();
    }
    deleteMatching(journal, record.stat, guard);
    syncDirectory();
  }

  return {
    owner: options.owner,
    profile,
    identity: identity(parent.stat),
    assertCurrent: check,
    get(cacheKey: string, assertCurrent: Check) {
      assertCurrent();
      check();
      const item = read(child(codec.name(cacheKey)), ICON_SLOT_LIMIT);
      check();
      assertCurrent();
      return item && codec.open(cacheKey, item.bytes);
    },
    async put(cacheKey: string, bytes: Uint8Array, assertCurrent: Check) {
      assertCurrent();
      const destination = child(codec.name(cacheKey));
      const { slot, url } = codec.seal(cacheKey, bytes);
      const digest = iconDigest(slot);
      await exclusive(assertCurrent, guard => {
        const target = lookupEntry(destination);
        if (target && !ordinary(target)) changed();
        const id = randomUUID();
        const journal = child('txn-' + id + '.journal');
        const temp = child(id + '.tmp');
        guard();
        const record = fs.openSync(journal, 'wx', 0o600);
        try {
          guard();
          fs.writeFileSync(record, codec.signRecord([id, cacheKey, digest]));
          fs.fsyncSync(record);
          syncDirectory();
          guard();
          const file = fs.openSync(temp, 'wx', 0o600);
          try {
            const opened = fs.fstatSync(file, { bigint: true });
            guard();
            fs.writeFileSync(record, codec.signRecord([id, digest, identity(opened)]));
            fs.fsyncSync(record);
            guard();
            fs.writeFileSync(file, slot);
            fs.fsyncSync(file);
            guard();
            const candidate = read(temp, ICON_SLOT_LIMIT);
            const current = lookupEntry(destination);
            if (!candidate || !same(candidate.stat, opened) || iconDigest(candidate.bytes) !== digest ||
              (target ? !current || !ordinary(current) || !same(target, current) || target.ctimeNs !== current.ctimeNs : current)) changed();
            replacePinnedSibling(temp, destination, opened.ino, true);
            syncDirectory();
          } finally { fs.closeSync(file); }
          deleteMatching(journal, fs.fstatSync(record, { bigint: true }), guard);
          syncDirectory();
        } finally { fs.closeSync(record); }
      });
      assertCurrent();
      return url;
    },
    recover(assertCurrent: Check) {
      return exclusive(assertCurrent, guard => {
        for (const entry of fs.readdirSync(parent.path)) {
          if (transactionName.test(entry)) recoverOne(entry, guard);
        }
      });
    },
    close() {
      closed = true;
      parent.close();
      root.close();
    },
  };
}
