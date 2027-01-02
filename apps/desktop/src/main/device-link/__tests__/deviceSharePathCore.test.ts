import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DeviceSharePolicy } from '../../../shared/deviceShare.js';
import { readSharedProjectContext } from '../deviceShareContextCore.js';
import { isInsideCanonicalRoot } from '../deviceSharePathCore.js';
import { deviceShareWorkspace } from '../deviceShareWorkspaceCore.js';

vi.mock('node:path', async importOriginal => {
  const paths = await importOriginal<typeof import('node:path')>();
  return { ...paths, default: paths.win32 };
});
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  const directory = { isDirectory: () => true, isSymbolicLink: () => false, isFile: () => false };
  return {
    ...fs,
    realpath: async (file: string) => file.replace('c:\\teams\\PROJECT', 'C:\\Teams\\Project')
      .replace('Project\\alias', 'project\\task'),
    stat: async () => directory,
    lstat: async (file: string) => {
      if (file.endsWith('.git') || file.endsWith('.md') || file.endsWith('skills')) {
        throw Object.assign(Error(), { code: 'ENOENT' });
      }
      return directory;
    },
  };
});
vi.mock('../../remote-agent/windowsPowerShell.js', () => ({
  resolveInstalledPowerShell: () => { throw Error('unexpected shell launch'); },
}));

const root = 'C:\\Teams\\Project';
const sibling = 'C:\\Teams\\project\\task';
const policy: DeviceSharePolicy = { directories: [root], worktree: 'optional', maxPermissionMode: 'plan' };
const { signal } = new AbortController();

beforeEach(() => { vi.stubGlobal('process', Object.create(process, { platform: { value: 'win32' } })); });
afterEach(() => { vi.unstubAllGlobals(); });

it.each([
  ['C:\\', root, true],
  ['D:\\', root, false],
  ['\\\\server\\share\\', '\\\\server\\share\\task', true],
  [root, root + '-other\\task', false],
  [root, root + '\\..\\other', false],
  [root, sibling, false],
] as const)('checks canonical Windows path segments under %s for %s', (base, target, allowed) => {
  expect(isInsideCanonicalRoot(base, target)).toBe(allowed);
});

it('rejects a case-distinct Windows sibling before collecting parent rules', async () => {
  await expect(readSharedProjectContext(root, sibling, signal)).rejects.toThrow('DEVICE_SHARE_DENIED');
});

it.each([sibling, root + '\\alias'])('rejects Windows workspace preparation outside the canonical root at %s', async cwd => {
  await expect(deviceShareWorkspace.open(cwd, null, policy, signal, root))
    .rejects.toThrow('DEVICE_SHARE_WORKSPACE_UNAVAILABLE');
});

it.each([sibling, root + '\\alias'])('rejects a restricted stat outside the canonical Windows root at %s', async path => {
  await expect(deviceShareWorkspace.run(root, { kind: 'stat', path }, root, signal, true))
    .rejects.toThrow('DEVICE_SHARE_WORKSPACE_UNAVAILABLE');
});

it.each([sibling, root + '\\alias'])('rejects an outside shell cwd before launching PowerShell at %s', async cwd => {
  await expect(deviceShareWorkspace.run(root, { kind: 'shell', command: 'pwd', cwd }, root, signal))
    .rejects.toThrow('DEVICE_SHARE_WORKSPACE_UNAVAILABLE');
});

it.each([root, root + '\\task', 'c:\\teams\\PROJECT\\task'])('accepts Windows paths resolving inside the selected project at %s', async cwd => {
  await expect(deviceShareWorkspace.open(cwd, null, policy, signal, root))
    .resolves.toEqual({ cwd: cwd === root ? root : root + '\\task' });
});
