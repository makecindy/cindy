import { expect, it } from 'vitest';
import {
  findHostIpcEntry, hostIpcFingerprint, hostIpcPath, HOST_IPC_CONTRACT_HEADER,
} from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';
import { DOCUMENT_LIFETIME_CONTROL } from '../maker-ipc/writableDirectoryPickerGrant';

const legacy = {
  'maker:provider:detect': '282be22d1bff5296',
  'maker:provider:models-fetch': 'b797afc1e61c3898',
} as const;

function fixture(channel: keyof typeof legacy, offered: Map<string, string>, catalog: object, rejectContract = false) {
  const owner = { dataOwnerId: 'owner', ownerGeneration: 1, canEnterApp: true };
  const controller = new AbortController();
  const stream = { id: 'stream', instance: 'host', owner, signal: controller.signal };
  const calls: string[] = [];
  const result = channel.endsWith(':detect') ? { candidates: [], reason: 'insufficient_evidence', catalog } : catalog;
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
      if (rejectContract) return Response.json({ ok: false, error: { code: 'contract_mismatch' } }, { status: 409 });
      return Response.json({ ok: true, result });
    },
  });
  const invoke = (baseUrl: string, modelsUrl?: string) => proxy.invoke(findHostIpcEntry(channel)!, [{
    agent: 'pi', authMethod: 'apiKey', baseUrl, ...(modelsUrl && { modelsUrl }), ...(channel.endsWith(':detect') && { requestId: 'probe' }),
  }], { id: 'window', signal: controller.signal });
  return { invoke, calls, result, close: () => controller.abort() };
}

for (const channel of Object.keys(legacy) as (keyof typeof legacy)[]) {
  it('preserves inferred Copilot protocol provenance on ' + channel, async () => {
    const extended = findHostIpcEntry(channel + ':v3')!;
    const model = { id: 'chat', name: 'Chat', nativeApiInferred: true, discoveredMetadata: { nativeApi: 'openai-completions' } };
    const v2 = findHostIpcEntry(channel + ':v2')!;
    const f = fixture(channel, new Map([[channel, legacy[channel]], [v2.channel, hostIpcFingerprint(v2)],
      [extended.channel, hostIpcFingerprint(extended)]]),
      { ok: true, complete: true, models: [model] });
    try {
      await expect(f.invoke('https://api.githubcopilot.com')).resolves.toEqual(f.result);
      expect(f.calls).toEqual([extended.channel]);
    } finally { f.close(); }
  });

  it.each(['https://ordinary.test/v1', 'https://openrouter.ai/api/v1'])('%s forwards ' + channel + ' to a legacy Host', async url => {
    const catalog = { ok: true, ...(channel.endsWith(':models-fetch') && { complete: true }), models: [{ id: 'chat', name: 'Chat' }] };
    const f = fixture(channel, new Map([[channel, legacy[channel]]]), catalog);
    try {
      const missesImageCatalog = channel.endsWith(':models-fetch') && url.includes('openrouter.ai');
      await expect(f.invoke(url)).resolves.toEqual(missesImageCatalog ? { ...catalog, complete: false } : f.result);
      expect(f.calls).toEqual([channel]);
    } finally { f.close(); }
  });

  it.each(['https://ordinary.test/v1', 'https://openrouter.ai/api/v1'])('%s negotiates ' + channel + ' with a current Host', async url => {
    const extended = findHostIpcEntry(channel + ':v2')!;
    const model = { id: 'chat', name: 'Chat', ...(url.includes('openrouter.ai') && { openRouterTextOnly: true }) };
    const f = fixture(channel, new Map([[channel, legacy[channel]], [extended.channel, hostIpcFingerprint(extended)]]),
      { ok: true, complete: false, models: [model] });
    try {
      await expect(f.invoke(url)).resolves.toEqual(f.result);
      expect(f.calls).toEqual([extended.channel]);
    } finally { f.close(); }
  });

  it('negotiates ' + channel + ':v4 when the Host offers the admission rejection code', async () => {
    const v2 = findHostIpcEntry(channel + ':v2')!;
    const v3 = findHostIpcEntry(channel + ':v3')!;
    const latest = findHostIpcEntry(channel + ':v4')!;
    const catalog = { ok: true, complete: false, models: [{ id: 'chat', name: 'Chat' }] };
    const f = fixture(channel, new Map([[channel, legacy[channel]], [v2.channel, hostIpcFingerprint(v2)],
      [v3.channel, hostIpcFingerprint(v3)], [latest.channel, hostIpcFingerprint(latest)]]), catalog);
    try {
      await expect(f.invoke('https://ordinary.test/v1')).resolves.toEqual(f.result);
      expect(f.calls).toEqual([latest.channel]);
    } finally { f.close(); }
  });

  it('keeps ' + channel + ':v3 against a Host that predates the admission rejection code', async () => {
    const v2 = findHostIpcEntry(channel + ':v2')!;
    const v3 = findHostIpcEntry(channel + ':v3')!;
    const catalog = { ok: true, complete: false, models: [{ id: 'chat', name: 'Chat' }] };
    const f = fixture(channel, new Map([[channel, legacy[channel]], [v2.channel, hostIpcFingerprint(v2)],
      [v3.channel, hostIpcFingerprint(v3)]]), catalog);
    try {
      await expect(f.invoke('https://ordinary.test/v1')).resolves.toEqual(f.result);
      expect(f.calls).toEqual([v3.channel]);
    } finally { f.close(); }
  });

  it('keeps ' + channel + ':v3 when a newer Host advertises an unknown v4 contract', async () => {
    const v2 = findHostIpcEntry(channel + ':v2')!;
    const v3 = findHostIpcEntry(channel + ':v3')!;
    const catalog = { ok: true, complete: false, models: [{ id: 'chat', name: 'Chat' }] };
    const f = fixture(channel, new Map([[channel, legacy[channel]], [v2.channel, hostIpcFingerprint(v2)],
      [v3.channel, hostIpcFingerprint(v3)], [channel + ':v4', 'unknown']]), catalog);
    try {
      await expect(f.invoke('https://ordinary.test/v1')).resolves.toEqual(f.result);
      expect(f.calls).toEqual([v3.channel]);
    } finally { f.close(); }
  });

  it('never replays ' + channel + ' on the legacy route after the Host rejects a negotiated contract', async () => {
    const extended = findHostIpcEntry(channel + ':v2')!;
    const f = fixture(channel, new Map([[channel, legacy[channel]], [extended.channel, hostIpcFingerprint(extended)]]), {}, true);
    try {
      await expect(f.invoke('https://ordinary.test/v1')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      await expect(f.invoke('https://ordinary.test/v1')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(f.calls).toEqual([extended.channel]);
    } finally { f.close(); }
  });

  it.each([
    { reason: 'no catalog channel', offered: new Map<string, string>() },
    { reason: 'unknown legacy fingerprint', offered: new Map([[channel, 'unknown']]) },
    { reason: 'unknown extended fingerprint', offered: new Map([[channel, legacy[channel]], [channel + ':v2', 'unknown']]) },
    { reason: 'unknown protocol marker fingerprint', offered: new Map([[channel, legacy[channel]], [channel + ':v3', 'unknown']]) },
  ])('refuses $reason before forwarding ' + channel, async ({ offered }) => {
    const f = fixture(channel, offered, { ok: true });
    try {
      await expect(f.invoke('https://ordinary.test/v1')).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
      expect(f.calls).toEqual([]);
    } finally { f.close(); }
  });
}

it.each(['https://catalog.test/v1/models', 'https://openrouter.ai/api/v1/models?output_modalities=speech'])(
  'preserves the legacy completeness of an explicitly configured catalog at %s', async modelsUrl => {
    const channel = 'maker:provider:models-fetch';
    const f = fixture(channel, new Map([[channel, legacy[channel]]]), { ok: true, complete: true, models: [] });
    try {
      await expect(f.invoke('https://openrouter.ai/api/v1', modelsUrl)).resolves.toEqual(f.result);
    } finally { f.close(); }
  });
