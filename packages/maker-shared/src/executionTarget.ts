export type ExecutionTarget =
  | { kind: 'local' }
  | { kind: 'host'; deviceId: string }
  | { kind: 'cloud'; deviceId: string }
  | { kind: 'ssh'; remoteHostId: string }
  | { kind: 'device-share'; shareId: string; hostDeviceId: string };

export interface ExecutionWorkspace {
  projectRoot: string;
  cwd: string;
  platform: 'linux' | 'win32' | 'darwin';
  isGitRepo: boolean;
}

export interface ExecutionCapabilities {
  projectContext?: true;
  shellTimeout?: true;
  backgroundJobs?: true;
  hostToolsOnly?: true;
}

export function executionCapabilities(description: unknown): ExecutionCapabilities {
  const fields = description && typeof description === 'object' ? description : {};
  const result: ExecutionCapabilities = {};
  for (const name of ['projectContext', 'shellTimeout', 'backgroundJobs', 'hostToolsOnly'] as const) {
    if (Object.hasOwn(fields, name) && Reflect.get(fields, name) === true) result[name] = true;
  }
  return result;
}

export function switchesSessionHost(target: ExecutionTarget) {
  return target.kind === 'host' || target.kind === 'cloud';
}
