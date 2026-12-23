import path from 'node:path';
import fs from 'node:fs';
import { captureProjectRoot, assertProjectRootSync } from '@cindy/maker-core/at-resources';
import { parseCindyNodeScriptPath } from '../../../../desktop/src/main/scheduler-host/pre-run-hook-protocol.js';
import { normalizeWorkingDirForStorage } from '../../../../desktop/src/shared/workingDir.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureLocalSession, captureWindow, type OperationAuthority } from './deviceOperationOrigin.js';

export function matchesScheduleWorkingDir(candidate: string | null, sessionCwd: string): boolean {
  const normalizedSession = normalizeWorkingDirForStorage(sessionCwd);
  if (!normalizedSession) return false;
  if (candidate === null) return true;
  const normalizedCandidate = normalizeWorkingDirForStorage(candidate);
  return normalizedCandidate !== null && normalizedCandidate === normalizedSession;
}

interface HookRequest {
  targetSessionId: string;
  workingDir?: string;
  command: string;
}

interface AuthorizedHook {
  readonly command: string;
  readonly workingDir: string;
  readonly scripts: readonly string[];
  assertCurrent(): void;
}

function denied(): never {
  throw new Error('[PERMISSION_DENIED] Schedule hook approval changed');
}

async function bindScript(cwd: string, script: string) {
  if (!script || script.split(/[\\/]/).includes('..')) denied();
  const file = path.resolve(cwd, script);
  function identity() {
    const stat = fs.lstatSync(file, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n || !stat.ino) denied();
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  }
  const first = identity();
  const parent = await captureProjectRoot(path.dirname(file));
  return {
    file,
    check() {
      assertProjectRootSync(parent);
      if (identity() !== first) denied();
    },
  };
}

export function createScheduleHookAuthority(ports: OperationAuthority & {
  approvedHook?(request: HostIpcHandlerContext, sessionId: string, cwd: string, command: string): {
    scripts: readonly string[]; assertApproved(): void;
  } | null;
}) {
  const signing = new WeakMap<HostIpcHandlerContext, object>();
  const grants = new WeakMap<HostIpcHandlerContext, { id: string; cwd: string | null; hook: AuthorizedHook }>();

  async function authorize(request: HostIpcHandlerContext, input: HookRequest) {
    grants.delete(request);
    const attempt = {};
    signing.set(request, attempt);
    const { targetSessionId: id, workingDir, command } = input;
    if (!id || !command.trim() || command.includes('\0') || command.length > 32768) denied();
    const original = captureWindow(ports, request);
    const session = captureLocalSession(id, original.owner.dataOwnerId);
    const cwd = session.cwd;
    if (!cwd || !path.isAbsolute(cwd) || (workingDir != null && !matchesScheduleWorkingDir(workingDir, cwd))) denied();
    const approval = ports.approvedHook?.(request, id, cwd, command);
    const script = parseCindyNodeScriptPath(command);
    if (!approval && (!script || !path.resolve(cwd, script).startsWith(path.resolve(cwd) + path.sep))) denied();
    const paths = [...new Set([...(script ? [script] : []), ...(approval?.scripts ?? [])])];
    if (paths.length > 16) denied();
    const saved = () => session.snapshot.client.withMemberDatabase?.(db => {
      const rows = db.prepare(
        "SELECT id, working_dir FROM schedules WHERE target_session_id=? AND pre_run_hook_command=? AND source='user' ORDER BY id",
      ).all(id, command) as Array<{ id: string; working_dir: string | null }>;
      return rows.find(row => matchesScheduleWorkingDir(row.working_dir, cwd))?.id;
    });
    const schedule = approval ? null : saved();
    if (!approval && !schedule) denied();
    const approved = () => {
      original.check();
      session.assertCurrent();
      if (approval) approval.assertApproved();
      else if (schedule !== saved()) denied();
    };
    approved();
    const [directory, scripts] = await Promise.all([
      captureProjectRoot(cwd), Promise.all(paths.map(file => bindScript(cwd, file))),
    ]);
    if (signing.get(request) !== attempt) denied();
    const hook: AuthorizedHook = Object.freeze({
      workingDir: directory.canonical, command, scripts: Object.freeze(scripts.map(item => item.file)),
      assertCurrent() {
        approved();
        assertProjectRootSync(directory);
        for (const item of scripts) item.check();
      },
    });
    hook.assertCurrent();
    grants.set(request, { id, cwd: workingDir ?? null, hook });
  }

  function capture(request: HostIpcHandlerContext, id: string | null, cwd: string | null, command: string) {
    signing.delete(request);
    const grant = grants.get(request);
    grants.delete(request);
    if (!grant || grant.id !== id || grant.cwd !== cwd || grant.hook.command !== command) return null;
    grant.hook.assertCurrent();
    return grant.hook;
  }

  return { authorize, capture };
}
