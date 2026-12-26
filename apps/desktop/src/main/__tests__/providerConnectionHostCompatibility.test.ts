import { expect, it } from 'vitest';
import {
  findHostIpcEntry, hostIpcFingerprint, hostIpcPath, HOST_IPC_CONTRACT_HEADER,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';
import { DOCUMENT_LIFETIME_CONTROL } from '../maker-ipc/writableDirectoryPickerGrant';

const channel = 'maker:provider:test-connection';
const legacy = '5c2a62a8b3dc4768';
const args = [{
  kind: 'adhoc',
  spec: {
    agent: 'codex', authMethod: 'apiKey', baseUrl: 'https://ordinary.test/v1', modelId: 'chat', wireProtocol: 'openai-chat',
  },
}];

function fixture(offered: Map<string, string>, result: object) {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1, canEnterApp: true };
  const controller = new AbortController();
  const stream = { id: 'stream', instance: 'host', owner, signal: controller.signal };
  const calls: string[] = [];
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: stream.instance,
    readOwner: () => owner, applyAuthState() {}, modelConnection: () => stream,
    fetch: async (url, init) => {
      const path = new URL(String(url)).pathname;
      if (path === '/control/ipc-manifest') return Response.json({ protocol: 1, instanceId: stream.instance,
        entries: [...offered].map(([name, fingerprint]) => ({ channel: name, fingerprint })) });
      if (path === hostIpcPath(DOCUMENT_LIFETIME_CONTROL)) return Response.json({ ok: true, result: 'ticket' });
      const name = decodeURIComponent(path.slice('/api/ipc/'.length));
      calls.push(name);
      expect(offered.has(name)).toBe(true);
      expect(new Headers(init?.headers).get(HOST_IPC_CONTRACT_HEADER)).toBe(offered.get(name));
      expect(JSON.parse(String(init?.body))).toMatchObject({ documentTicket: 'ticket', owner: { dataOwnerId: 'owner', ownerGeneration: 1 } });
      return Response.json({ ok: true, result });
    },
  });
  const invoke = () => proxy.invoke(findHostIpcEntry(channel)!, args, { id: 'window', signal: controller.signal });
  return { invoke, calls, close: () => controller.abort() };
}

it('forwards ' + channel + ' to a legacy Host', async () => {
  const result = { ok: false, code: 'AUTH_FORBIDDEN', status: 403, latencyMs: 2, decision: 'blocked' };
  const f = fixture(new Map([[channel, legacy]]), result);
  try {
    await expect(f.invoke()).resolves.toEqual(result);
    expect(f.calls).toEqual([channel]);
  } finally { f.close(); }
});

it('negotiates ' + channel + ':v2 and keeps the admission rejection code', async () => {
  const extended = findHostIpcEntry(channel + ':v2')!;
  const result = {
    ok: false, code: 'PROVIDER_CLIENT_ADMISSION_REJECTED', status: 422, latencyMs: 2, decision: 'blocked',
    attempts: [{ baseUrl: 'https://ordinary.test/v1', wireProtocol: 'openai-chat', code: 'PROVIDER_CLIENT_ADMISSION_REJECTED', status: 422, decision: 'blocked' }],
  };
  const f = fixture(new Map([[channel, legacy], [extended.channel, hostIpcFingerprint(extended)]]), result);
  try {
    await expect(f.invoke()).resolves.toEqual(result);
    expect(f.calls).toEqual([extended.channel]);
  } finally { f.close(); }
});

it('refuses the legacy fingerprint when a current Host offers an unknown ' + channel + ':v2 contract', async () => {
  const extended = findHostIpcEntry(channel + ':v2')!;
  const f = fixture(new Map([[channel, legacy], [extended.channel, 'unknown']]), { ok: true, latencyMs: 0 });
  try {
    await expect(f.invoke()).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(f.calls).toEqual([]);
  } finally { f.close(); }
});
