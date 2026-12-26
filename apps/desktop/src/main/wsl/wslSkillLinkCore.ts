import path from 'node:path';

import { WSL_RESOLVE_NODE_SNIPPET } from './wslFileServiceBootstrapCore.js';
import type { WslExecTransport } from './wslExecTransportCore.js';
import { isWithinPosixRoot, parseWslUncPath, toWslUncPath } from './wslPathCore.js';

export type WslSkillLinkFailureCode =
  | 'WSL_SKILL_LINK_UNAVAILABLE'
  | 'WSL_SKILL_LINK_DENIED'
  | 'WSL_SKILL_LINK_BOUNDARY'
  | 'WSL_SKILL_LINK_FAILED';

export type WslSkillLinkResult =
  | {
      readonly ok: true;
      readonly dev: string;
      readonly ino: string;
      readonly readlinkTarget: string;
      readonly relativeTarget: string;
    }
  | {
      readonly ok: false;
      readonly code: WslSkillLinkFailureCode;
      readonly errnoCode?: string;
      readonly message: string;
    };

export type WslSkillRollbackStatus =
  | 'removed'
  | 'missing'
  | 'replaced'
  | 'unsafe'
  | 'boundary'
  | 'unavailable'
  | 'failed';

export interface WslSkillRollbackResult {
  readonly ok: boolean;
  readonly status: WslSkillRollbackStatus;
  readonly removed: boolean;
  readonly restored?: boolean;
  readonly quarantinePath?: string;
  readonly quarantineUnc?: string;
  readonly message?: string;
}

export interface CreateWslSkillSymlinkInput {
  readonly rootUnc: string;
  readonly linkUnc: string;
  readonly targetUnc: string;
  readonly getTransport: (distro: string) => Promise<WslExecTransport | null>;
}

export interface VerifyWslSkillSymlinkInput {
  readonly rootUnc: string;
  readonly linkUnc: string;
  readonly expectedDev: string;
  readonly expectedIno: string;
  readonly expectedReadlink: string;
  readonly getTransport: (distro: string) => Promise<WslExecTransport | null>;
}

const NON_NEGATIVE_INT_RE = /^[0-9]+$/;
const POSITIVE_INT_RE = /^[1-9][0-9]*$/;

function hasValidExpectedIdentity(input: VerifyWslSkillSymlinkInput): boolean {
  if (!NON_NEGATIVE_INT_RE.test(input.expectedDev)) return false;
  if (!POSITIVE_INT_RE.test(input.expectedIno)) return false;
  if (!input.expectedReadlink || input.expectedReadlink.startsWith('/') || input.expectedReadlink.includes('\0')) {
    return false;
  }
  return true;
}

export const LINUX_RENAMEAT2_NOREPLACE_PY = [
  'import ctypes, errno, os, sys',
  'parent_real, exp_dev, exp_ino, old_name, new_name = sys.argv[1:6]',
  'dfd = os.open(parent_real, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)',
  'try:',
  '    st = os.fstat(dfd)',
  '    if str(st.st_dev) != exp_dev or str(st.st_ino) != exp_ino:',
  '        sys.exit(2)',
  '    fn = None',
  '    for lib_name in (None, "libc.so.6"):',
  '        try:',
  '            lib = ctypes.CDLL(lib_name, use_errno=True)',
  '            fn = getattr(lib, "renameat2", None)',
  '            if fn is not None:',
  '                break',
  '        except OSError:',
  '            pass',
  '    if fn is None:',
  '        sys.exit(4)',
  '    fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]',
  '    fn.restype = ctypes.c_int',
  '    if fn(dfd, os.fsencode(old_name), dfd, os.fsencode(new_name), 1) == 0:',
  '        sys.exit(0)',
  '    sys.exit(17 if ctypes.get_errno() == errno.EEXIST else 3)',
  'finally:',
  '    os.close(dfd)',
].join('\n');

const LINUX_VERIFY_OR_ROLLBACK_SYMLINK_NODE_SCRIPT = [
  "const { execFileSync } = require('node:child_process');",
  "const crypto = require('node:crypto');",
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  `const RENAMEAT2_NOREPLACE_PY = ${JSON.stringify(LINUX_RENAMEAT2_NOREPLACE_PY)};`,
  String.raw`
const [mode, rootPosix, parentPosix, linkName, expectedDev, expectedIno, expectedReadlink] = process.argv.slice(1);

function within(root, candidate) {
  if (root === '/') return candidate.startsWith('/');
  return candidate === root || candidate.startsWith(root + '/');
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function inspectEntry(entryPath) {
  const st = fs.lstatSync(entryPath, { bigint: true });
  const actualReadlink = st.isSymbolicLink() ? fs.readlinkSync(entryPath) : '';
  const matched =
    st.isSymbolicLink() &&
    st.ino !== 0n &&
    st.dev.toString() === expectedDev &&
    st.ino.toString() === expectedIno &&
    actualReadlink === expectedReadlink;
  return { st, actualReadlink, matched };
}

function tryAtomicRestoreDirectoryNoReplace(parentReal, parentDev, parentIno, quarantineName, targetName) {
  try {
    execFileSync(
      'python3',
      ['-c', RENAMEAT2_NOREPLACE_PY, parentReal, parentDev, parentIno, quarantineName, targetName],
      { stdio: 'ignore', timeout: 5000 },
    );
    return true;
  } catch {
    return false;
  }
}

let fd;
try {
  if (!linkName || linkName === '.' || linkName === '..' || linkName.includes('/') || linkName.includes('\0')) {
    emit({ ok: false, status: 'boundary', matched: false, removed: false, message: 'Invalid link basename' });
    process.exit(0);
  }
  if (!/^[0-9]+$/.test(expectedDev || '') || !/^[1-9][0-9]*$/.test(expectedIno || '') || !expectedReadlink || expectedReadlink.startsWith('/') || expectedReadlink.includes('\0')) {
    emit({ ok: false, status: 'unsafe', matched: false, removed: false, message: 'Uncertain expected symlink identity' });
    process.exit(0);
  }
  const rootReal = fs.realpathSync(rootPosix);
  fd = fs.openSync(parentPosix, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const fdPath = '/proc/self/fd/' + fd;
  const parentReal = fs.realpathSync(fdPath);
  if (!within(rootReal, parentReal)) {
    emit({ ok: false, status: 'boundary', matched: false, removed: false, message: 'Skill link parent escapes project root' });
    process.exit(0);
  }
  const fdStat = fs.fstatSync(fd, { bigint: true });
  const parentStat = fs.lstatSync(parentReal, { bigint: true });
  if (fdStat.dev !== parentStat.dev || fdStat.ino !== parentStat.ino) {
    emit({ ok: false, status: 'boundary', matched: false, removed: false, message: 'Skill link parent identity drifted' });
    process.exit(0);
  }
  const linkViaFd = path.posix.join(fdPath, linkName);
  let inspected;
  try {
    inspected = inspectEntry(linkViaFd);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      emit({
        ok: mode === 'rollback',
        status: 'missing',
        matched: false,
        removed: false,
      });
      process.exit(0);
    }
    throw err;
  }
  if (mode === 'verify') {
    emit({
      ok: inspected.matched,
      status: inspected.matched ? 'matched' : 'replaced',
      matched: inspected.matched,
      removed: false,
    });
    process.exit(0);
  }
  if (!inspected.matched) {
    emit({
      ok: false,
      status: 'replaced',
      matched: false,
      removed: false,
      message: 'Entry at skill link path no longer matches created symlink; foreign entry preserved',
    });
    process.exit(0);
  }
  const quarantineName = '.cindy-skill-rb-' + process.pid + '-' + crypto.randomBytes(8).toString('hex');
  const quarantineViaFd = path.posix.join(fdPath, quarantineName);
  const quarantinePosix = path.posix.join(parentReal, quarantineName);
  try {
    fs.renameSync(linkViaFd, quarantineViaFd);
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      emit({ ok: true, status: 'missing', matched: false, removed: false });
      process.exit(0);
    }
    throw err;
  }
  const quarantined = inspectEntry(quarantineViaFd);
  if (quarantined.matched) {
    try {
      fs.unlinkSync(quarantineViaFd);
    } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
    }
    emit({ ok: true, status: 'removed', matched: true, removed: true });
    process.exit(0);
  }
  let restored = false;
  if (!quarantined.st.isDirectory()) {
    try {
      fs.linkSync(quarantineViaFd, linkViaFd);
      try {
        fs.unlinkSync(quarantineViaFd);
      } catch {}
      restored = true;
    } catch {
      restored = false;
    }
  } else {
    restored = tryAtomicRestoreDirectoryNoReplace(
      parentReal,
      fdStat.dev.toString(),
      fdStat.ino.toString(),
      quarantineName,
      linkName,
    );
  }
  emit({
    ok: false,
    status: 'replaced',
    matched: false,
    removed: false,
    restored,
    quarantinePath: restored ? undefined : quarantinePosix,
    message: restored
      ? 'Concurrent replacement detected during rollback; foreign entry restored and preserved'
      : 'Concurrent replacement detected during rollback; foreign entry preserved at quarantine path: ' + quarantinePosix,
  });
} catch (err) {
  emit({
    ok: false,
    status: 'failed',
    matched: false,
    removed: false,
    message: String(err && err.message ? err.message : err),
  });
} finally {
  if (fd !== undefined) {
    try { fs.closeSync(fd); } catch {}
  }
}
`,
].join('\n');

const LINUX_VERIFY_WRAPPER_SH = [
  'set -u',
  WSL_RESOLVE_NODE_SNIPPET,
  'NODE_INFO="$(resolve_node_bin || true)"',
  'if [ -z "$NODE_INFO" ]; then',
  '  printf \'{"ok":false,"status":"unavailable","matched":false,"removed":false,"message":"WSL_NODE_UNAVAILABLE"}\\n\'',
  '  exit 0',
  'fi',
  'NODE_BIN="${NODE_INFO%%\t*}"',
  'exec "$NODE_BIN" -e "$1" -- "$2" "$3" "$4" "$5" "$6" "$7" "$8"',
].join('\n');

interface RawVerifyOrRollbackResponse {
  ok?: unknown;
  status?: unknown;
  matched?: unknown;
  removed?: unknown;
  restored?: unknown;
  quarantinePath?: unknown;
  message?: unknown;
}

function normalizeRollbackStatus(raw: unknown): WslSkillRollbackStatus {
  switch (raw) {
    case 'removed':
    case 'missing':
    case 'replaced':
    case 'unsafe':
    case 'boundary':
    case 'unavailable':
    case 'failed':
      return raw;
    default:
      return 'failed';
  }
}

async function runVerifyOrRollback(
  mode: 'verify' | 'rollback',
  input: VerifyWslSkillSymlinkInput,
): Promise<WslSkillRollbackResult> {
  if (!hasValidExpectedIdentity(input)) {
    return {
      ok: false,
      status: 'unsafe',
      removed: false,
      message: 'Uncertain expected symlink identity',
    };
  }
  const parsedRoot = parseWslUncPath(input.rootUnc);
  const parsedLink = parseWslUncPath(input.linkUnc);
  if (!parsedRoot || !parsedLink) {
    return {
      ok: false,
      status: 'boundary',
      removed: false,
      message: 'Invalid WSL path for skill symlink verification',
    };
  }
  if (parsedRoot.distro.toLowerCase() !== parsedLink.distro.toLowerCase()) {
    return {
      ok: false,
      status: 'boundary',
      removed: false,
      message: 'Skill symlink paths span different WSL distros',
    };
  }
  if (parsedLink.posixPath === '/') {
    return {
      ok: false,
      status: 'boundary',
      removed: false,
      message: 'Skill symlink path cannot be root',
    };
  }

  const linkParentPosix = path.posix.dirname(parsedLink.posixPath);
  const linkBasename = path.posix.basename(parsedLink.posixPath);
  if (!isWithinPosixRoot(parsedRoot.posixPath, linkParentPosix)) {
    return {
      ok: false,
      status: 'boundary',
      removed: false,
      message: 'Skill symlink parent escapes WSL project root',
    };
  }

  let transport: WslExecTransport | null;
  try {
    transport = await input.getTransport(parsedRoot.distro);
  } catch (err) {
    return {
      ok: false,
      status: 'unavailable',
      removed: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  if (!transport) {
    return {
      ok: false,
      status: 'unavailable',
      removed: false,
      message: `WSL2 transport unavailable for distro ${parsedRoot.distro}`,
    };
  }

  let execResult;
  try {
    execResult = await transport.execArgv(
      [
        '/bin/sh',
        '-c',
        LINUX_VERIFY_WRAPPER_SH,
        'sh',
        LINUX_VERIFY_OR_ROLLBACK_SYMLINK_NODE_SCRIPT,
        mode,
        parsedRoot.posixPath,
        linkParentPosix,
        linkBasename,
        input.expectedDev,
        input.expectedIno,
        input.expectedReadlink,
      ],
      { timeoutMs: 15_000 },
    );
  } catch (err) {
    return {
      ok: false,
      status: 'unavailable',
      removed: false,
      message: err instanceof Error ? err.message : String(err),
    };
  }
  if (execResult.timedOut || execResult.aborted) {
    return {
      ok: false,
      status: 'unavailable',
      removed: false,
      message: execResult.timedOut ? 'WSL rollback command timed out' : 'WSL rollback command aborted',
    };
  }
  const lastLine = execResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);
  if (!lastLine) {
    return {
      ok: false,
      status: 'failed',
      removed: false,
      message: `WSL ${mode} returned empty output (exit=${execResult.exitCode})`,
    };
  }
  try {
    const parsed = JSON.parse(lastLine) as RawVerifyOrRollbackResponse;
    const status =
      parsed.ok === true && parsed.status === undefined
        ? mode === 'rollback'
          ? 'removed'
          : 'missing'
        : normalizeRollbackStatus(parsed.status);
    const quarantinePath =
      typeof parsed.quarantinePath === 'string' && parsed.quarantinePath.startsWith('/')
        ? parsed.quarantinePath
        : undefined;
    let quarantineUnc: string | undefined;
    if (quarantinePath) {
      try {
        quarantineUnc = toWslUncPath(parsedRoot.distro, quarantinePath, parsedRoot.host);
      } catch {
        quarantineUnc = undefined;
      }
    }
    return {
      ok: parsed.ok === true,
      status,
      removed: parsed.removed === true,
      restored: typeof parsed.restored === 'boolean' ? parsed.restored : undefined,
      quarantinePath,
      quarantineUnc,
      message: typeof parsed.message === 'string' ? parsed.message : undefined,
    };
  } catch {
    return {
      ok: false,
      status: 'failed',
      removed: false,
      message: `WSL ${mode} returned invalid JSON payload`,
    };
  }
}

export async function verifyWslSkillSymlink(input: VerifyWslSkillSymlinkInput): Promise<boolean> {
  const result = await runVerifyOrRollback('verify', input);
  return result.ok;
}

export function rollbackWslSkillSymlink(
  input: VerifyWslSkillSymlinkInput,
): Promise<WslSkillRollbackResult> {
  return runVerifyOrRollback('rollback', input);
}

const LINUX_CREATE_SYMLINK_NODE_SCRIPT = String.raw`
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const [rootPosix, parentPosix, linkName, targetPosix, relTarget] = process.argv.slice(1);

function within(root, candidate) {
  if (root === '/') return candidate.startsWith('/');
  return candidate === root || candidate.startsWith(root + '/');
}

function emit(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

let fd;
let stageViaFd;
try {
  if (!linkName || linkName === '.' || linkName === '..' || linkName.includes('/') || linkName.includes('\0')) {
    emit({ ok: false, kind: 'boundary', message: 'Invalid link basename' });
    process.exit(0);
  }
  const rootReal = fs.realpathSync(rootPosix);
  fd = fs.openSync(parentPosix, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
  const fdPath = '/proc/self/fd/' + fd;
  const parentReal = fs.realpathSync(fdPath);
  if (!within(rootReal, parentReal)) {
    emit({ ok: false, kind: 'boundary', message: 'Skill link parent escapes project root' });
    process.exit(0);
  }
  const fdStat = fs.fstatSync(fd, { bigint: true });
  const parentStat = fs.lstatSync(parentReal, { bigint: true });
  if (fdStat.dev !== parentStat.dev || fdStat.ino !== parentStat.ino) {
    emit({ ok: false, kind: 'boundary', message: 'Skill link parent identity drifted' });
    process.exit(0);
  }
  const targetReal = fs.realpathSync(targetPosix);
  if (!within(rootReal, targetReal)) {
    emit({ ok: false, kind: 'boundary', message: 'Skill link target escapes project root' });
    process.exit(0);
  }
  if (!fs.statSync(targetReal).isDirectory()) {
    emit({ ok: false, kind: 'boundary', message: 'Skill link target is not a directory' });
    process.exit(0);
  }
  const linkViaFd = path.posix.join(fdPath, linkName);
  const stageName = '.cindy-skill-stage-' + process.pid + '-' + crypto.randomBytes(8).toString('hex');
  stageViaFd = path.posix.join(fdPath, stageName);
  fs.symlinkSync(relTarget, stageViaFd);
  const staged = fs.lstatSync(stageViaFd, { bigint: true });
  const stagedTarget = staged.isSymbolicLink() ? fs.readlinkSync(stageViaFd) : '';
  if (!staged.isSymbolicLink() || staged.ino === 0n || stagedTarget !== relTarget) {
    emit({ ok: false, kind: 'boundary', message: 'Staged symlink failed verification' });
    process.exit(0);
  }
  let expectedStagedIdentity = null;
  try {
    fs.linkSync(stageViaFd, linkViaFd);
    expectedStagedIdentity = { dev: staged.dev, ino: staged.ino };
    try { fs.unlinkSync(stageViaFd); } catch {}
    stageViaFd = undefined;
  } catch (linkErr) {
    const linkCode = linkErr && typeof linkErr === 'object' ? linkErr.code : undefined;
    if (linkCode === 'EEXIST' || linkCode === 'EACCES' || linkCode === 'EROFS') {
      throw linkErr;
    }
    try { fs.unlinkSync(stageViaFd); } catch {}
    stageViaFd = undefined;
    fs.symlinkSync(relTarget, linkViaFd);
  }
  const created = fs.lstatSync(linkViaFd, { bigint: true });
  const actualTarget = created.isSymbolicLink() ? fs.readlinkSync(linkViaFd) : '';
  const identityMatched =
    expectedStagedIdentity === null ||
    (created.dev === expectedStagedIdentity.dev && created.ino === expectedStagedIdentity.ino);
  if (!created.isSymbolicLink() || created.ino === 0n || actualTarget !== relTarget || !identityMatched) {
    emit({
      ok: false,
      kind: 'boundary',
      message: 'Created symlink failed verification; entry at target path preserved without unlink',
    });
    process.exit(0);
  }
  emit({
    ok: true,
    dev: created.dev.toString(),
    ino: created.ino.toString(),
    readlinkTarget: actualTarget,
  });
} catch (err) {
  const code = err && typeof err === 'object' ? err.code : undefined;
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS' || code === 'EEXIST') {
    emit({ ok: false, kind: 'denied', errnoCode: code, message: String(err.message || code) });
  } else {
    emit({ ok: false, kind: 'failed', errnoCode: typeof code === 'string' ? code : undefined, message: String(err && err.message ? err.message : err) });
  }
} finally {
  if (stageViaFd !== undefined) {
    try { fs.unlinkSync(stageViaFd); } catch {}
  }
  if (fd !== undefined) {
    try { fs.closeSync(fd); } catch {}
  }
}
`;

const LINUX_SYMLINK_WRAPPER_SH = [
  'set -u',
  WSL_RESOLVE_NODE_SNIPPET,
  'NODE_INFO="$(resolve_node_bin || true)"',
  'if [ -z "$NODE_INFO" ]; then',
  '  printf \'{"ok":false,"kind":"unavailable","message":"WSL_NODE_UNAVAILABLE"}\\n\'',
  '  exit 0',
  'fi',
  'NODE_BIN="${NODE_INFO%%\t*}"',
  'exec "$NODE_BIN" -e "$1" -- "$2" "$3" "$4" "$5" "$6"',
].join('\n');

interface RawLinuxSymlinkResponse {
  ok?: unknown;
  kind?: unknown;
  dev?: unknown;
  ino?: unknown;
  readlinkTarget?: unknown;
  errnoCode?: unknown;
  message?: unknown;
}

export function computeWslSkillRelativeTarget(linkUnc: string, targetUnc: string): {
  distro: string;
  linkParentPosix: string;
  linkBasename: string;
  targetPosix: string;
  relativeTarget: string;
} | null {
  const parsedLink = parseWslUncPath(linkUnc);
  const parsedTarget = parseWslUncPath(targetUnc);
  if (!parsedLink || !parsedTarget) return null;
  if (parsedLink.distro.toLowerCase() !== parsedTarget.distro.toLowerCase()) return null;
  if (parsedLink.posixPath === '/') return null;

  const linkParentPosix = path.posix.dirname(parsedLink.posixPath);
  const linkBasename = path.posix.basename(parsedLink.posixPath);
  if (!linkBasename || linkBasename === '.' || linkBasename === '..') return null;

  const relativeTarget = path.posix.relative(linkParentPosix, parsedTarget.posixPath);
  if (!relativeTarget || path.posix.isAbsolute(relativeTarget)) return null;

  return {
    distro: parsedLink.distro,
    linkParentPosix,
    linkBasename,
    targetPosix: parsedTarget.posixPath,
    relativeTarget,
  };
}

export async function createWslSkillSymlink(
  input: CreateWslSkillSymlinkInput,
): Promise<WslSkillLinkResult> {
  const parsedRoot = parseWslUncPath(input.rootUnc);
  const resolved = computeWslSkillRelativeTarget(input.linkUnc, input.targetUnc);
  if (!parsedRoot || !resolved) {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_BOUNDARY',
      message: 'Invalid WSL path for skill symlink',
    };
  }
  if (parsedRoot.distro.toLowerCase() !== resolved.distro.toLowerCase()) {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_BOUNDARY',
      message: 'Skill symlink paths span different WSL distros',
    };
  }
  if (
    !isWithinPosixRoot(parsedRoot.posixPath, resolved.linkParentPosix) ||
    !isWithinPosixRoot(parsedRoot.posixPath, resolved.targetPosix)
  ) {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_BOUNDARY',
      message: 'Skill symlink path escapes WSL project root',
    };
  }

  let transport: WslExecTransport | null;
  try {
    transport = await input.getTransport(parsedRoot.distro);
  } catch (err) {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_UNAVAILABLE',
      message: err instanceof Error ? err.message : String(err),
    };
  }
  if (!transport) {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_UNAVAILABLE',
      message: `WSL2 transport unavailable for distro ${parsedRoot.distro}`,
    };
  }

  let execResult;
  try {
    execResult = await transport.execArgv(
      [
        '/bin/sh',
        '-c',
        LINUX_SYMLINK_WRAPPER_SH,
        'sh',
        LINUX_CREATE_SYMLINK_NODE_SCRIPT,
        parsedRoot.posixPath,
        resolved.linkParentPosix,
        resolved.linkBasename,
        resolved.targetPosix,
        resolved.relativeTarget,
      ],
      { timeoutMs: 15_000 },
    );
  } catch (err) {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_UNAVAILABLE',
      message: err instanceof Error ? err.message : String(err),
    };
  }

  if (execResult.timedOut || execResult.aborted) {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_UNAVAILABLE',
      message: execResult.timedOut ? 'WSL symlink command timed out' : 'WSL symlink command aborted',
    };
  }

  const lastLine = execResult.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1);

  if (!lastLine) {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_FAILED',
      message: `WSL symlink returned empty output (exit=${execResult.exitCode})`,
    };
  }

  let parsed: RawLinuxSymlinkResponse;
  try {
    parsed = JSON.parse(lastLine) as RawLinuxSymlinkResponse;
  } catch {
    return {
      ok: false,
      code: 'WSL_SKILL_LINK_FAILED',
      message: 'WSL symlink returned invalid JSON payload',
    };
  }

  if (
    parsed.ok === true &&
    typeof parsed.dev === 'string' &&
    NON_NEGATIVE_INT_RE.test(parsed.dev) &&
    typeof parsed.ino === 'string' &&
    POSITIVE_INT_RE.test(parsed.ino) &&
    typeof parsed.readlinkTarget === 'string'
  ) {
    return {
      ok: true,
      dev: parsed.dev,
      ino: parsed.ino,
      readlinkTarget: parsed.readlinkTarget,
      relativeTarget: resolved.relativeTarget,
    };
  }

  const message = typeof parsed.message === 'string' ? parsed.message : 'WSL symlink failed';
  const errnoCode = typeof parsed.errnoCode === 'string' ? parsed.errnoCode : undefined;
  if (parsed.kind === 'boundary') {
    return { ok: false, code: 'WSL_SKILL_LINK_BOUNDARY', errnoCode, message };
  }
  if (parsed.kind === 'denied') {
    return { ok: false, code: 'WSL_SKILL_LINK_DENIED', errnoCode, message };
  }
  if (parsed.kind === 'unavailable') {
    return { ok: false, code: 'WSL_SKILL_LINK_UNAVAILABLE', errnoCode, message };
  }
  return { ok: false, code: 'WSL_SKILL_LINK_FAILED', errnoCode, message };
}
