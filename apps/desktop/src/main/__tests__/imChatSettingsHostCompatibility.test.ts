import { expect, it } from 'vitest';
import {
  findHostIpcEntry, hostIpcFingerprint, hostIpcPath, HOST_IPC_CONTRACT_HEADER,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';
import { DOCUMENT_LIFETIME_CONTROL } from '../maker-ipc/writableDirectoryPickerGrant';

const original = new Map([
  ['maker:im-chat-settings:list', 'd353cd6bc58f735a'],
  ['maker:im-chat-settings:set', 'a300a795736f226d'],
  ['maker:im-chat-settings:resume-members', '9d265f9aa0d65531'],
]);
const current = new Map(original);
for (const key of original.keys()) {
  const entry = findHostIpcEntry(key + ':v2')!;
  current.set(entry.channel, hostIpcFingerprint(entry));
}

function fixture(offered: Map<string, string>) {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1, canEnterApp: true };
  const controller = new AbortController();
  const stream = { id: 'stream', instance: 'host', owner, signal: controller.signal };
  const calls: string[] = [];
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: stream.instance,
    readOwner: () => owner, applyAuthState() {}, modelConnection: () => stream,
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/control/ipc-manifest') return Response.json({
        protocol: 1, instanceId: stream.instance,
        entries: [...offered].map(([channel, fingerprint]) => ({ channel, fingerprint })),
      });
      if (path === hostIpcPath(DOCUMENT_LIFETIME_CONTROL)) return Response.json({ ok: true, result: 'ticket' });
      const name = decodeURIComponent(path.slice('/api/ipc/'.length));
      expect(new Headers(init?.headers).get(HOST_IPC_CONTRACT_HEADER)).toBe(offered.get(name));
      const { args } = JSON.parse(String(init?.body));
      calls.push(name);
      const view = {
        chatId: 'oc_group', kind: 'group', name: null, avatarUrl: null, project: null, route: null,
        permissionMode: null, members: true, membersPaused: false,
        ...(name.endsWith(':v2') ? { receiveTopicVideos: args[2]?.receiveTopicVideos === true } : {}),
      };
      const result = name.includes(':list')
        ? { channel: args[0], connected: true, source: 'local', listError: null, chats: [view], projects: [], channelProject: null }
        : view;
      return Response.json({ ok: true, result });
    },
  });
  const invoke = (action: string, args: unknown[]) => proxy.invoke(findHostIpcEntry('maker:im-chat-settings:' + action)!,
    args, { id: 'window', signal: controller.signal });
  return { invoke, calls, close: () => controller.abort() };
}

it('keeps the three original fingerprints offered to older desktops', () => {
  for (const [name, fingerprint] of original) expect(hostIpcFingerprint(findHostIpcEntry(name)!)).toBe(fingerprint);
});

it.each(['old', 'partial', 'mismatch', 'current'])('negotiates Feishu settings with a %s Host', async mode => {
  const offered = new Map(mode === 'old' ? original : current);
  if (mode === 'partial') offered.delete('maker:im-chat-settings:set:v2');
  if (mode === 'mismatch') offered.set('maker:im-chat-settings:resume-members:v2', 'other');
  const f = fixture(offered);
  try {
    const result = await f.invoke('list', ['feishu', {}]);
    await f.invoke('set', ['feishu', 'oc_group', { members: true }, null]);
    await f.invoke('resume-members', ['feishu', 'oc_group', null]);
    expect(f.calls).toEqual([...original.keys()].map(name => mode === 'current' ? name + ':v2' : name));
    const saveVideo = () => f.invoke('set', ['feishu', 'oc_group', { receiveTopicVideos: true }, null]);
    if (mode === 'current') {
      expect(result).toMatchObject({ chats: [{ receiveTopicVideos: false }] });
      await expect(saveVideo()).resolves.toMatchObject({ receiveTopicVideos: true });
    } else {
      expect(result).not.toHaveProperty('chats.0.receiveTopicVideos');
      await expect(saveVideo()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(f.calls).toHaveLength(3);
    }
  } finally { f.close(); }
});

it('leaves non-Feishu groups on the original channels even when v2 is available', async () => {
  const f = fixture(current);
  try {
    await f.invoke('list', ['telegram', {}]);
    await f.invoke('set', ['telegram', '-1001', { members: true }, null]);
    await f.invoke('resume-members', ['telegram', '-1001', null]);
    expect(f.calls).toEqual([...original.keys()]);
  } finally { f.close(); }
});

it.each(['complete', 'missing', 'changed'])('requires a %s set of v3 contracts for member access', async mode => {
  const offered = new Map(current);
  for (const key of original.keys()) {
    const entry = findHostIpcEntry(key + ':v3')!;
    offered.set(entry.channel, hostIpcFingerprint(entry));
  }
  if (mode === 'missing') offered.delete('maker:im-chat-settings:resume-members:v3');
  if (mode === 'changed') offered.set('maker:im-chat-settings:list:v3', 'other');
  const f = fixture(offered);
  try {
    await f.invoke('list', ['feishu', {}]);
    const patch = { memberFullAccess: { enabled: true, binding: 'a'.repeat(64) } };
    const send = () => f.invoke('set', ['feishu', 'oc_group', patch, null]);
    if (mode === 'complete') {
      await send();
      expect(f.calls).toEqual(['maker:im-chat-settings:list:v3', 'maker:im-chat-settings:set:v3']);
    } else {
      await expect(send()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(f.calls).toEqual(['maker:im-chat-settings:list:v2']);
    }
  } finally { f.close(); }
});
