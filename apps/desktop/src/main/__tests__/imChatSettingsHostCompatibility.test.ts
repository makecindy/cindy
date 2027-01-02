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
        ...(name.endsWith(':v4') && args[2]?.inheritedEffort ? { inheritedEffort: args[2].inheritedEffort } : {}),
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

const currentV3 = new Map(current);
for (const key of original.keys()) {
  const entry = findHostIpcEntry(key + ':v3')!;
  currentV3.set(entry.channel, hostIpcFingerprint(entry));
}

it('leaves non-Feishu groups on the original channels even when v2 is available', async () => {
  const f = fixture(current);
  try {
    await f.invoke('list', ['telegram', {}]);
    await f.invoke('set', ['telegram', '-1001', { members: true }, null]);
    await f.invoke('resume-members', ['telegram', '-1001', null]);
    expect(f.calls).toEqual([...original.keys()]);
  } finally { f.close(); }
});

it('negotiates v3 across all channels including imessage and fails closed on older hosts for v3-only fields', async () => {
  const f3 = fixture(currentV3);
  try {
    await f3.invoke('list', ['imessage', { connectionId: 'a1b2c3d4e5f6' }]);
    await f3.invoke('set', ['telegram', '-1001', { memberPermission: 'all', groupActivation: 'always' }, null, 'a1b2c3d4e5f6']);
    await f3.invoke('resume-members', ['feishu', 'oc_group', null, 'a1b2c3d4e5f6']);
    expect(f3.calls).toEqual([...original.keys()].map(name => name + ':v3'));
  } finally { f3.close(); }

  const f2 = fixture(current);
  try {
    await expect(f2.invoke('list', ['imessage', {}])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(f2.invoke('list', ['feishu', { connectionId: 'a1b2c3d4e5f6' }])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(f2.invoke('set', ['feishu', 'oc_group', { memberPermission: 'all' }, null])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(f2.invoke('set', ['telegram', '-1001', { groupActivation: 'always' }, null])).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(f2.calls).toEqual([]);
  } finally { f2.close(); }
});

it.each(['complete', 'partial', 'older'])('saves effort without pinning a model against a %s v4 manifest', async mode => {
  const offered = new Map(currentV3);
  for (const key of original.keys()) {
    if (mode === 'older' || (mode === 'partial' && key.endsWith(':list'))) continue;
    const entry = findHostIpcEntry(key + ':v4')!;
    offered.set(entry.channel, hostIpcFingerprint(entry));
  }
  const f = fixture(offered);
  try {
    const write = f.invoke('set', ['telegram', '-1001', { route: null, inheritedEffort: 'low' }, null, 'a1b2c3d4e5f6']);
    if (mode === 'complete') {
      await expect(write).resolves.toMatchObject({ route: null, inheritedEffort: 'low' });
      expect(f.calls).toEqual(['maker:im-chat-settings:set:v4']);
    } else {
      await expect(write).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(f.calls).toEqual([]);
      await f.invoke('set', ['telegram', '-1001', { route: null }, null, 'a1b2c3d4e5f6']);
      expect(f.calls).toEqual(['maker:im-chat-settings:set:v3']);
    }
  } finally { f.close(); }
});
