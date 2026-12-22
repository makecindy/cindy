import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';
import { createIpcError } from '../../shared/ipc-errors.js';
import { parseGeneratedScriptPath } from './hook-script-generator.js';
import { parseCindyNodeScriptPath } from './pre-run-hook-protocol.js';

interface HookAuthority {
  owner: string;
  device: string;
  root: string;
  rootIdentity: string;
  action: string;
  stateDirectory: string;
  managedScriptRoot: string;
  assertCurrent(): void;
}

interface HookDefinition { command: string; timeoutMs?: number }

const denied = () => createIpcError('PERMISSION_DENIED', 'Local authorization for this schedule hook is required');
const hash = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

function definitionDigest(authority: HookAuthority, hook: HookDefinition) {
  if (!authority.owner || !authority.device || !authority.action || !authority.rootIdentity) throw denied();
  const managedPath = parseCindyNodeScriptPath(hook.command) ?? parseGeneratedScriptPath(hook.command);
  let scriptHash: string | null = null;
  if (managedPath) {
    const scriptPath = path.resolve(authority.root, managedPath);
    const bytes = readBoundedFileNoFollowSync(scriptPath, 1024 * 1024, { containWithin: authority.managedScriptRoot });
    if (!bytes) throw denied();
    scriptHash = hash(bytes);
  }
  return hash(JSON.stringify([authority.owner, authority.device, authority.rootIdentity, authority.action,
    hook.command, hook.timeoutMs ?? null, scriptHash]));
}

function privateDirectory(authority: HookAuthority, create: boolean) {
  const ownerRoot = fs.realpathSync.native(authority.stateDirectory);
  const dir = path.join(ownerRoot, 'schedule-hook-authority');
  if (create) {
    try { fs.mkdirSync(dir, { mode: 0o700 }); }
    catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err; }
  }
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync.native(dir) !== dir) throw denied();
  return dir;
}

function writePrivateRecord(authority: HookAuthority, id: string, record: unknown) {
  authority.assertCurrent();
  const dir = privateDirectory(authority, true);
  const file = path.join(dir, id);
  const temp = stageExclusiveFileSync(file, JSON.stringify(record), 0o600);
  try {
    authority.assertCurrent();
    if (dir !== privateDirectory(authority, false)) throw denied();
    fs.linkSync(temp, file);
  } finally { fs.unlinkSync(temp); }
}

export function grantLocalScheduleHook(authority: HookAuthority, hook: HookDefinition) {
  authority.assertCurrent();
  const grant = randomUUID();
  const digest = definitionDigest(authority, hook);
  writePrivateRecord(authority, grant, digest);
  return grant;
}

export function assertLocalScheduleHook(authority: HookAuthority, grant: string, hook: HookDefinition) {
  authority.assertCurrent();
  if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(grant)) throw denied();
  try {
    const dir = privateDirectory(authority, false);
    const record = readBoundedFileNoFollowSync(path.join(dir, grant), 128, { containWithin: dir });
    if (!record || JSON.parse(record.toString()) !== definitionDigest(authority, hook)) throw denied();
  } catch { throw denied(); }
  authority.assertCurrent();
}

export function prepareProjectHook<T>(input: {
  source: 'shared' | 'new';
  authority: HookAuthority;
  hook: HookDefinition;
  grant?: string;
  plan: T;
  executionFence(): (() => void) | null;
}) {
  input.authority.assertCurrent();
  const fence = input.executionFence();
  if (!fence || !input.grant) {
    if (input.source === 'shared') return { kind: 'unavailable' } as const;
    const draft = randomUUID();
    writePrivateRecord(input.authority, draft + '.draft', { action: input.authority.action, plan: input.plan });
    return { kind: 'draft', draft } as const;
  }
  const grant = input.grant;
  const beforeDispatch = () => {
    fence();
    assertLocalScheduleHook(input.authority, grant, input.hook);
  };
  beforeDispatch();
  return { kind: 'authorized', beforeDispatch } as const;
}
