import fsSync from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { captureKeyDirectory } from './sshLocalFileCore.js';
import { captureSshKeySelection, SSH_PUBLIC_KEY_MAX_BYTES, type SshKeySelection } from './sshKeyOperationsCore.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { findGitBashExecutableOnWindows } from '../terminal/shellResolver.js';
import { isIpcError } from '../../shared/ipc-errors.js';

const execFileP = promisify(execFile);

function execFileWithSpawn(
  file: string,
  args: readonly string[],
  options: { env?: NodeJS.ProcessEnv } | undefined,
  onSpawn?: () => void,
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, [...args], options ?? {}, (error, stdout, stderr) => {
      if (error) {
        const enriched = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
        if (stdout !== undefined) enriched.stdout = String(stdout);
        if (stderr !== undefined) enriched.stderr = String(stderr);
        reject(enriched);
      } else {
        resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
      }
    });
    child?.once?.('spawn', () => onSpawn?.());
  });
}

export interface LocalSshKey {
  privateKeyPath: string;
  pubkeyPath: string;
  type: string;
  comment: string;
  fingerprintSha256: string | null;
  inAgent: boolean;
  mtimeIso: string | null;
}

export interface GenerateNewKeyResult {
  privateKeyPath: string;
  pubkeyPath: string;
  pubkeyContent: string;
  fingerprintSha256: string | null;
}

const SSH_DIR_DEFAULT = path.join(os.homedir(), '.ssh');

export async function listLocalSshKeys(options?: { directory?: string; check(): void; agentCurrent?(): void; selected(key: SshKeySelection): void; skipAgentProbe?: boolean }): Promise<LocalSshKey[]> {
  const dir = options?.directory ?? SSH_DIR_DEFAULT;
  options?.check();
  if (!fsSync.lstatSync(dir, { bigint: true, throwIfNoEntry: false })) return [];
  const original = captureKeyDirectory(dir);
  const current = () => { options?.check(); original(); };
  const checkScan = () => { options?.check(); original.checkEntries(); };
  const names = await fs.readdir(original.physical);
  checkScan();

  const selections: SshKeySelection[] = [];
  const nameSet = new Set(names);
  const isUnsupportedEntry = (name: string) => {
    const stat = fsSync.lstatSync(path.join(original.physical, name), { bigint: true });
    return !stat.isFile() || stat.nlink > 1n;
  };
  for (const name of names) {
    if (!name.endsWith('.pub')) continue;
    const privName = name.slice(0, -'.pub'.length);
    if (!nameSet.has(privName)) continue;
    current();
    if (isUnsupportedEntry(name) || isUnsupportedEntry(privName)) continue;
    selections.push(captureSshKeySelection(dir, path.join(dir, name)));
  }

  checkScan();
  const agentFingerprints = options?.skipAgentProbe
    ? []
    : await listAgentFingerprints(() => { current(); options?.agentCurrent?.(); });

  const keys: LocalSshKey[] = [];
  for (const selection of selections) {
    const pubContent = await selection.readForList(current);
    if (pubContent === null) continue;
    const key = await readKeyMetadata(selection, pubContent, agentFingerprints);
    current();
    selection.check();
    options?.selected(selection);
    keys.push(key);
  }

  keys.sort((a, b) => {
    const rank = (t: string) =>
      t === 'ed25519' ? 0 : t === 'rsa' ? 1 : t === 'ecdsa' ? 2 : 3;
    const r = rank(a.type) - rank(b.type);
    if (r !== 0) return r;
    return a.privateKeyPath.localeCompare(b.privateKeyPath);
  });
  current();
  for (const selection of selections) selection.check();
  current();
  return keys;
}

export async function generateNewKey(opts: {
  name?: string;
  comment?: string;
  passphrase?: string;
}, check?: () => void, dir = SSH_DIR_DEFAULT, onExecuted?: () => void): Promise<GenerateNewKeyResult> {
  const baseName = sanitizeFilename(opts.name ?? 'cindy');
  const comment = opts.comment ?? `cindy@${os.hostname()}`;
  const passphrase = opts.passphrase ?? '';
  check?.();
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const privPath = await pickNonCollidingPath(dir, baseName);
  const pubPath = `${privPath}.pub`;

  check?.();
  if ([privPath, pubPath].some(file => fsSync.lstatSync(file, { bigint: true, throwIfNoEntry: false }))) throw new Error('SSH key name was taken');
  await execFileWithSpawn('ssh-keygen', [
    '-t', 'ed25519',
    '-f', privPath,
    '-N', passphrase,
    '-C', comment,
    '-q',
  ], undefined, onExecuted).catch(() => { throw new Error('SSH key generation failed'); });

  await fs.access(privPath);
  await fs.access(pubPath);

  check?.();
  const selection = captureSshKeySelection(dir, pubPath);
  const pubkeyContent = await selection.read(check ?? (() => {}));
  const fingerprintSha256 = publicFingerprint(pubkeyContent);
  return { privateKeyPath: privPath, pubkeyPath: pubPath, pubkeyContent, fingerprintSha256 };
}

export type AgentFailureReason =
  | 'agent_unavailable'
  | 'bad_passphrase'
  | 'no_such_file'
  | 'other';

export interface AddKeyToAgentResult {
  success: boolean;
  failureReason: AgentFailureReason | null;
  errorHint: string | null;
  stderr: string;
}

export async function addKeyToAgent(opts: {
  privateKeyPath: string;
  passphrase?: string;
}, check?: () => void, onExecuted?: () => void): Promise<AddKeyToAgentResult> {
  const { privateKeyPath, passphrase } = opts;

  try {
    await fs.access(privateKeyPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const windowsPathProbeFailed =
      process.platform === 'win32' && code === 'UNKNOWN' && path.win32.isAbsolute(privateKeyPath);
    if (code === 'ENOENT' || windowsPathProbeFailed) {
      return {
        success: false,
        failureReason: 'no_such_file',
        errorHint: `private key file not found: ${privateKeyPath}`,
        stderr: String((err as Error).message),
      };
    }
  }

  if (!passphrase) {
    try {
      const args = sshAddArgs(privateKeyPath);
      check?.();
      const result = await execFileWithSpawn('ssh-add', args, undefined, onExecuted);
      return { success: true, failureReason: null, errorHint: null, stderr: result.stderr };
    } catch (err) {
      if (isIpcError(err)) throw err;
      return buildFailure(err);
    }
  }

  const askpassExt = process.platform === 'win32' ? '.cmd' : '.sh';
  const askpassPath = path.join(os.tmpdir(), `xdt-askpass-${process.pid}-${randomUUID()}${askpassExt}`);
  const scriptContent = process.platform === 'win32'
    ? '@echo off\r\nsetlocal EnableDelayedExpansion\r\necho(!CINDY_SSH_ASKPASS_VALUE!\r\n'
    : '#!/bin/sh\nprintf "%s\\n" "$CINDY_SSH_ASKPASS_VALUE"\n';

  check?.();
  const handle = await fs.open(askpassPath, 'wx', 0o700);
  let original: fsSync.BigIntStats | undefined;
  let reader: fs.FileHandle | undefined;
  const matches = (stat: fsSync.BigIntStats | undefined) => original && original.ino !== 0n &&
    stat?.isFile() && stat.dev === original.dev && stat.ino === original.ino;
  const ownsPath = () => matches(fsSync.lstatSync(askpassPath, { bigint: true, throwIfNoEntry: false }));
  try {
    original = await handle.stat({ bigint: true });
    check?.();
    await handle.writeFile(scriptContent);
    reader = await fs.open(askpassPath, fsSync.constants.O_RDONLY | (fsSync.constants.O_NOFOLLOW ?? 0) | (fsSync.constants.O_NONBLOCK ?? 0));
    if (!matches(await reader.stat({ bigint: true }))) throw new Error('Temporary helper changed');
    await handle.close();
    const args = sshAddArgs(privateKeyPath);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      CINDY_SSH_ASKPASS_VALUE: passphrase,
      SSH_ASKPASS: askpassPath,
      SSH_ASKPASS_REQUIRE: 'force',
    };
    if (process.platform === 'linux' && !env.DISPLAY) env.DISPLAY = ':0';

    check?.();
    if (!ownsPath()) throw new Error('Temporary helper changed');
    const result = await execFileWithSpawn('ssh-add', args, { env }, onExecuted);
    return { success: true, failureReason: null, errorHint: null, stderr: result.stderr };
  } catch (err) {
    if (isIpcError(err)) throw err;
    return buildFailure(err);
  } finally {
    try {
      if (ownsPath()) fsSync.unlinkSync(askpassPath);
    } finally {
      await Promise.all([handle.close(), reader?.close()]);
    }
  }
}

function sshAddArgs(privateKeyPath: string): string[] {
  if (process.platform === 'darwin') {
    return ['--apple-use-keychain', privateKeyPath];
  }
  return [privateKeyPath];
}

function classifyAgentFailure(err: unknown): { reason: AgentFailureReason; hint: string } {
  const e = err as NodeJS.ErrnoException & { stderr?: string; message: string };
  const stderr = String(e.stderr ?? '');
  const msg = stderr || e.message;

  if (e.code === 'ENOENT' || /not.*found|command not found/i.test(msg)) {
    return { reason: 'agent_unavailable', hint: 'ssh-add binary not found on PATH' };
  }
  if (/agent.*not.*running|could not open.*authentication agent|communication.*authentication agent|error connecting to agent/i.test(msg)) {
    return { reason: 'agent_unavailable', hint: 'ssh-agent is not running / SSH_AUTH_SOCK unreachable' };
  }
  if (/incorrect|bad passphrase|wrong passphrase/i.test(msg)) {
    return { reason: 'bad_passphrase', hint: 'passphrase rejected by ssh-add' };
  }
  if (/no such file|enoent/i.test(msg)) {
    return { reason: 'no_such_file', hint: 'private key file not found at expected path' };
  }
  return { reason: 'other', hint: 'ssh-add failed' };
}

function buildFailure(err: unknown): AddKeyToAgentResult {
  const { reason, hint } = classifyAgentFailure(err);
  return {
    success: false,
    failureReason: reason,
    errorHint: hint,
    stderr: String((err as Error & { stderr?: string }).stderr ?? (err as Error).message),
  };
}

export async function readPubkey(pubkeyPath: string): Promise<string> {
  const stat = await fs.stat(pubkeyPath, { bigint: true });
  if (stat.size > BigInt(SSH_PUBLIC_KEY_MAX_BYTES)) {
    throw new Error(`pubkey file unexpectedly large (${stat.size} bytes): ${pubkeyPath}`);
  }
  return (await fs.readFile(pubkeyPath, 'utf-8')).trim();
}

const DEFAULT_WINDOWS_GIT_BASH_PATH = 'C:\\Program Files\\Git\\bin\\bash.exe';

function powerShellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function buildInstallCommand(
  user: string,
  hostname: string,
  port: number | undefined,
  pubkeyPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const portArg = port && port !== 22 ? `-p ${port} ` : '';
  const file = platform === 'win32'
    ? pubkeyPath.replace(/\\/g, '/').replace(/^([a-z]):\//i, (_, drive: string) => '/' + drive.toLowerCase() + '/')
    : pubkeyPath;
  const destination = user + '@' + hostname;
  const simpleTarget = /^[a-z0-9_.-]+@[a-z0-9_.-]+$/i.test(destination);
  const target = simpleTarget ? destination : shellQuote(destination);
  const command = `ssh-copy-id ${portArg}-i ${shellQuote(file)} ${target}`;
  if (platform !== 'win32') return command;
  const bashPath = findGitBashExecutableOnWindows() ?? DEFAULT_WINDOWS_GIT_BASH_PATH;
  const argument = simpleTarget && /^[a-z0-9_./-]+$/i.test(file)
    ? `"ssh-copy-id ${portArg}-i ${file} ${target}"`
    : powerShellSingleQuote(command);
  return `& ${powerShellSingleQuote(bashPath)} -lc ${argument}`;
}

async function readKeyMetadata(
  { privateKeyPath: priv, pubkeyPath: pub }: SshKeySelection,
  pubContent: string,
  agentFingerprints: ReadonlyArray<string>,
): Promise<LocalSshKey> {
  const parts = pubContent.split(/\s+/);
  const typeRaw = parts[0] ?? '';
  const type = typeRaw.startsWith('ssh-') ? typeRaw.slice('ssh-'.length)
    : typeRaw.startsWith('ecdsa-') ? 'ecdsa'
    : typeRaw === 'sk-ssh-ed25519@openssh.com' ? 'ed25519-sk'
    : typeRaw === 'sk-ecdsa-sha2-nistp256@openssh.com' ? 'ecdsa-sk'
    : typeRaw || 'unknown';
  const comment = parts.slice(2).join(' ');

  const fingerprintSha256 = publicFingerprint(pubContent);
  const inAgent = fingerprintSha256 != null && agentFingerprints.includes(fingerprintSha256);

  let mtimeIso: string | null = null;
  try {
    const stat = await fs.stat(priv, { bigint: true });
    mtimeIso = new Date(stat.mtime).toISOString();
  } catch {
  }

  return {
    privateKeyPath: priv,
    pubkeyPath: pub,
    type,
    comment,
    fingerprintSha256,
    inAgent,
    mtimeIso,
  };
}

async function listAgentFingerprints(check?: () => void): Promise<string[]> {
  try {
    check?.();
    const { stdout } = await execFileP('ssh-add', ['-l']);
    check?.();
    const out: string[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      const m = /SHA256:[A-Za-z0-9+/=]+/.exec(line);
      if (m) out.push(m[0]);
    }
    return out;
  } catch {
    return [];
  }
}

function publicFingerprint(content: string): string | null {
  const blob = content.split(/\s+/)[1];
  if (!blob || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob)) return null;
  return 'SHA256:' + createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64').replace(/=+$/, '');
}

async function pickNonCollidingPath(dir: string, base: string): Promise<string> {
  for (let i = 0; i < 100; i += 1) {
    const candidate = path.join(dir, i === 0 ? base : `${base}-${i}`);
    if (!(await pathExists(candidate)) && !(await pathExists(`${candidate}.pub`))) {
      return candidate;
    }
  }
  throw new Error(`too many existing keys named ${base}-N under ${dir}`);
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await fs.lstat(p, { bigint: true });
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function sanitizeFilename(s: string): string {
  const cleaned = s.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'cindy';
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
