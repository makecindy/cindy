import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { findGitBashExecutableOnWindows } from '../terminal/shellResolver.js';

const execFileP = promisify(execFile);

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

export async function listLocalSshKeys(): Promise<LocalSshKey[]> {
  const dir = SSH_DIR_DEFAULT;
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }

  const pairs: { priv: string; pub: string }[] = [];
  const nameSet = new Set(names);
  for (const name of names) {
    if (!name.endsWith('.pub')) continue;
    const privName = name.slice(0, -'.pub'.length);
    if (!nameSet.has(privName)) continue;
    pairs.push({
      priv: path.join(dir, privName),
      pub: path.join(dir, name),
    });
  }

  const agentFingerprints = await listAgentFingerprints();

  const keys: LocalSshKey[] = [];
  for (const { priv, pub } of pairs) {
    keys.push(await readKeyMetadata(priv, pub, agentFingerprints));
  }

  keys.sort((a, b) => {
    const rank = (t: string) =>
      t === 'ed25519' ? 0 : t === 'rsa' ? 1 : t === 'ecdsa' ? 2 : 3;
    const r = rank(a.type) - rank(b.type);
    if (r !== 0) return r;
    return a.privateKeyPath.localeCompare(b.privateKeyPath);
  });
  return keys;
}

export async function generateNewKey(opts: {
  name?: string;
  comment?: string;
  passphrase?: string;
}): Promise<GenerateNewKeyResult> {
  const baseName = sanitizeFilename(opts.name ?? 'cindy');
  const comment = opts.comment ?? `cindy@${os.hostname()}`;
  const passphrase = opts.passphrase ?? '';
  const dir = SSH_DIR_DEFAULT;
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });

  const privPath = await pickNonCollidingPath(dir, baseName);
  const pubPath = `${privPath}.pub`;

  await execFileP('ssh-keygen', [
    '-t', 'ed25519',
    '-f', privPath,
    '-N', passphrase,
    '-C', comment,
    '-q',
  ]);

  await fs.access(privPath);
  await fs.access(pubPath);

  const pubkeyContent = (await fs.readFile(pubPath, 'utf-8')).trim();
  const fingerprintSha256 = await readFingerprint(pubPath);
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
}): Promise<AddKeyToAgentResult> {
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
      const result = await execFileP('ssh-add', args);
      return { success: true, failureReason: null, errorHint: null, stderr: result.stderr };
    } catch (err) {
      return buildFailure(err);
    }
  }

  const askpassExt = process.platform === 'win32' ? '.cmd' : '.sh';
  const askpassPath = path.join(os.tmpdir(), `xdt-askpass-${process.pid}-${Date.now()}${askpassExt}`);
  let scriptContent: string;
  if (process.platform === 'win32') {
    const winSafe = passphrase
      .replace(/%/g, '%%')
      .replace(/[&|<>()^]/g, '^$&');
    scriptContent = `@echo off\r\nsetlocal disabledelayedexpansion\r\necho(${winSafe}\r\n`;
  } else {
    const safePass = passphrase.replace(/'/g, `'\\''`);
    scriptContent = `#!/bin/sh\nprintf '%s\\n' '${safePass}'\n`;
  }

  await fs.writeFile(askpassPath, scriptContent, { mode: 0o700 });

  try {
    const args = sshAddArgs(privateKeyPath);
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      SSH_ASKPASS: askpassPath,
      SSH_ASKPASS_REQUIRE: 'force',
    };
    if (process.platform === 'linux' && !env.DISPLAY) env.DISPLAY = ':0';

    const result = await execFileP('ssh-add', args, { env });
    return { success: true, failureReason: null, errorHint: null, stderr: result.stderr };
  } catch (err) {
    return buildFailure(err);
  } finally {
    try {
      await fs.writeFile(askpassPath, '0'.repeat(scriptContent.length));
      await fs.unlink(askpassPath);
    } catch {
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
  if (/agent.*not.*running|could not open.*authentication agent|communication.*authentication agent/i.test(msg)) {
    return { reason: 'agent_unavailable', hint: 'ssh-agent is not running / SSH_AUTH_SOCK unreachable' };
  }
  if (/incorrect|bad passphrase|wrong passphrase/i.test(msg)) {
    return { reason: 'bad_passphrase', hint: 'passphrase rejected by ssh-add' };
  }
  if (/no such file|enoent/i.test(msg)) {
    return { reason: 'no_such_file', hint: 'private key file not found at expected path' };
  }
  return { reason: 'other', hint: `ssh-add failed: ${msg.slice(0, 200)}` };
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
  const stat = await fs.stat(pubkeyPath);
  if (stat.size > 4096) {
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
  if (platform === 'win32') {
    const bashPubkey = toGitBashPath(pubkeyPath);
    const bashPath = findGitBashExecutableOnWindows() ?? DEFAULT_WINDOWS_GIT_BASH_PATH;
    return `& ${powerShellSingleQuote(bashPath)} -lc "ssh-copy-id ${portArg}-i ${bashPubkey} ${user}@${hostname}"`;
  }
  return `ssh-copy-id ${portArg}-i ${shellQuote(pubkeyPath)} ${user}@${hostname}`;
}

function toGitBashPath(p: string): string {
  const home = os.homedir();
  const sshDir = path.join(home, '.ssh');
  if (p === sshDir || p.startsWith(sshDir + path.sep)) {
    const rel = p.slice(sshDir.length + 1).replace(/\\/g, '/');
    return `~/.ssh/${rel}`;
  }
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
  if (m) {
    return `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
  }
  return p;
}

async function readKeyMetadata(
  priv: string,
  pub: string,
  agentFingerprints: ReadonlyArray<string>,
): Promise<LocalSshKey> {
  let pubContent = '';
  try {
    pubContent = (await fs.readFile(pub, 'utf-8')).trim();
  } catch {
  }

  const parts = pubContent.split(/\s+/);
  const typeRaw = parts[0] ?? '';
  const type = typeRaw.startsWith('ssh-') ? typeRaw.slice('ssh-'.length)
    : typeRaw.startsWith('ecdsa-') ? 'ecdsa'
    : typeRaw === 'sk-ssh-ed25519@openssh.com' ? 'ed25519-sk'
    : typeRaw === 'sk-ecdsa-sha2-nistp256@openssh.com' ? 'ecdsa-sk'
    : typeRaw || 'unknown';
  const comment = parts.slice(2).join(' ');

  const fingerprintSha256 = await readFingerprint(pub);
  const inAgent = fingerprintSha256 != null && agentFingerprints.includes(fingerprintSha256);

  let mtimeIso: string | null = null;
  try {
    const stat = await fs.stat(priv);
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

async function listAgentFingerprints(): Promise<string[]> {
  try {
    const { stdout } = await execFileP('ssh-add', ['-l']);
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

async function readFingerprint(pubkeyPath: string): Promise<string | null> {
  try {
    const { stdout } = await execFileP('ssh-keygen', ['-lf', pubkeyPath]);
    const m = /SHA256:[A-Za-z0-9+/=]+/.exec(stdout);
    return m ? m[0] : null;
  } catch {
    return null;
  }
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
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function sanitizeFilename(s: string): string {
  const cleaned = s.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'cindy';
}

function shellQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}
