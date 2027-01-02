import { expect, it } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';
import { DOCUMENT_LIFETIME_CONTROL } from '../maker-ipc/writableDirectoryPickerGrant';

const list = 'worktree-recycle:list';
const control = 'worktree-recycle:control';
const legacy = [[list, '08be8de1e5c91c33'], [control, '02013f8c09605234']] as const;
const current = [list, control].map((channel) => {
  const entry = findHostIpcEntry(`${channel}:v2`)!;
  return [entry.channel, hostIpcFingerprint(entry)] as const;
});
const target = { id: 'a'.repeat(64), generation: 'g1' };

function connect(offered: ReadonlyArray<readonly [string, string]>) {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1, canEnterApp: true };
  const controller = new AbortController();
  const stream = { id: 'stream', instance: 'host', owner, signal: controller.signal };
  const calls: string[] = [];
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: stream.instance,
    readOwner: () => owner, applyAuthState() {}, modelConnection: () => stream,
    fetch: async (url) => {
      const path = new URL(String(url)).pathname;
      if (path === '/control/ipc-manifest') return Response.json({ protocol: 1, instanceId: stream.instance,
        entries: offered.map(([channel, fingerprint]) => ({ channel, fingerprint })) });
      if (path === hostIpcPath(DOCUMENT_LIFETIME_CONTROL)) return Response.json({ ok: true, result: 'ticket' });
      const channel = decodeURIComponent(path.slice('/api/ipc/'.length));
      calls.push(channel);
      if (channel.startsWith(control)) return Response.json({ ok: true });
      return Response.json({ ok: true, result: [{
        ...target, name: 'fixture', path: '/fixture', state: 'paused', failures: 1,
        reason: channel === list ? 'submodule' : 'submodule-unpushed',
      }] });
    },
  });
  const invoke = (channel: string, args: unknown[]) =>
    proxy.invoke(findHostIpcEntry(channel)!, args, { id: 'window', signal: controller.signal });
  return { calls, invoke, close: () => controller.abort() };
}

it('reads detailed submodule reasons and sends delete decisions to a current Host', async ({ onTestFinished }) => {
  const host = connect([...legacy, ...current]);
  onTestFinished(host.close);
  await expect(host.invoke(list, [])).resolves.toMatchObject([{ reason: 'submodule-unpushed' }]);
  await host.invoke(control, [{ ...target, action: 'discard' }]);
  expect(host.calls).toEqual([`${list}:v2`, `${control}:v2`]);
});

it('keeps retry and keep working on an older Host and refuses to send it a delete decision', async ({ onTestFinished }) => {
  const host = connect(legacy);
  onTestFinished(host.close);
  await expect(host.invoke(list, [])).resolves.toMatchObject([{ reason: 'submodule' }]);
  await host.invoke(control, [{ ...target, action: 'keep' }]);
  await expect(host.invoke(control, [{ ...target, action: 'discard' }])).rejects.toThrow();
  expect(host.calls).toEqual([list, control]);
});
