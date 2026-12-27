import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { expect, it, vi } from 'vitest';
import { checkHostIpcArgs, findHostIpcEntry } from '@cindy/maker-shared/host-ipc-registry';
import { WORKTREE_PROVISIONING_CHANNELS } from '../../shared/worktreeProvisioning';

const source = readFileSync(new URL('../preload.ts', import.meta.url), 'utf8');
const start = source.indexOf('  worktreeListProvisioning: (');
const end = source.indexOf('  onWorktreeProvisioningChanged:', start);
if (start < 0 || end <= start) throw new Error('worktree provisioning bridge not found');
const compiled = ts.transpileModule(`const bridge = {${source.slice(start, end)}};`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

it.each([
  ['worktreeRetryProvisioning', WORKTREE_PROVISIONING_CHANNELS.RETRY, 'task'],
  ['worktreeRecordProvisioningFailure', WORKTREE_PROVISIONING_CHANNELS.RECORD_FAILURE,
    { sessionId: 'task', baseRepo: '/repo', sourceBranch: 'main', name: 'cindy/pick', onDemand: true, agentKind: 'codex', sparseProfile: 'client', error: 'disk full' }],
  ['worktreeDismissProvisioning', WORKTREE_PROVISIONING_CHANNELS.DISMISS, 'task'],
])('%s reaches its registered local-only channel with the same input', async (method, channel, input) => {
  const reply = { ok: true };
  const invoke = vi.fn(async () => reply);
  const bridge = new Function('ipcRenderer', `${compiled}; return bridge;`)({ invoke }) as Record<string, (value: unknown) => Promise<unknown>>;
  await expect(bridge[method]!(input)).resolves.toBe(reply);
  expect(invoke).toHaveBeenCalledExactlyOnceWith(channel, input);
  const entry = findHostIpcEntry(channel)!;
  expect(entry).toMatchObject({ audience: ['local'], sender: 'trusted-app-renderer', nativeOnly: true });
  expect(checkHostIpcArgs(entry, [input])).toBeNull();
});
