import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { configureCodexCatalogBinary } from '../../agent-binaries/codexCatalogVersion.js';
import { describe, it, expect, vi } from 'vitest';
import codexPackage from '../../../../../../tools/codex-package/latest.json';
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import * as appSessionState from '../../appSessionState.js';
import { acceptsModelSourceSnapshot, modelSourceRequestSignature } from '../model-source-snapshots.js';

import {
  buildModelsFetchRequest,
  fetchProviderModels,
  type ProviderModelsFetchSpec,
} from '../provider-model-fetch.js';

function spec(over: Partial<ProviderModelsFetchSpec> = {}): ProviderModelsFetchSpec {
  return {
    agent: 'claude-code',
    baseUrl: 'https://api.acme.example/anthropic',
    apiKey: 'sk-test',
    ...over,
  };
}

function fakeResponse(status: number, body: string): Response {
  return new Response(body, { status, headers: { 'content-type': 'application/json' } });
}

describe('implicit Codex model manifests', () => {
  it.each([undefined, 'https://relay.example/team/v1/models?client_version=0.147.0'])(
    'refreshes the Sub2API preset catalog for the packaged runtime (%s)', async modelsUrl => {
      const fetcher = vi.fn(async url => {
        const current = String(url) === `https://relay.example/team/v1/models?client_version=${codexPackage.version}`;
        return fakeResponse(200, JSON.stringify({ models: [{ slug: current ? 'gpt-6.2-sol' : 'gpt-5.6-sol' }] }));
      });
      const result = await fetchProviderModels(spec({ agent: 'pi', catalogPresetId: 'sub2api',
        baseUrl: 'https://relay.example/team/v1', wireProtocol: 'openai-responses', modelsUrl }), fetcher);
      expect(result).toMatchObject({ ok: true, models: [{ id: 'gpt-6.2-sol' }] });
      expect(fetcher).toHaveBeenCalledTimes(1);
    });
  it('discovers current models after the selected Codex package changes', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'cindy-codex-catalog-'));
    try {
      await writeFile(path.join(root, 'codex-package.json'), JSON.stringify({ version: '0.167.2', entrypoint: 'bin/codex' }));
      configureCodexCatalogBinary(() => path.join(root, 'bin', 'codex'));
      const fetcher = vi.fn(async url => fakeResponse(200, JSON.stringify({
        models: [{ slug: new URL(String(url)).searchParams.get('client_version') === '0.167.2' ? 'gpt-6.2-sol' : 'gpt-5.6-sol' }],
      })));
      for (const route of [
        { agent: 'codex' as const },
        { agent: 'pi' as const, catalogPresetId: 'sub2api' },
        { agent: 'claude-code' as const, catalogPresetId: 'sub2api', modelsUrl: 'https://relay.example/v1/models?client_version=0.147.0' },
      ]) {
        const result = await fetchProviderModels(spec({ ...route, baseUrl: 'https://relay.example/v1' }), fetcher);
        expect(result.models?.map(model => model.id)).toEqual(['gpt-6.2-sol']);
      }
      expect(fetcher).toHaveBeenCalledTimes(3);
    } finally {
      configureCodexCatalogBinary(() => undefined);
      await rm(root, { recursive: true, force: true });
    }
  });
  it('requests the Codex capability view only for an implicit Codex Responses catalog', () => {
    expect(buildModelsFetchRequest(spec({ agent: 'codex', wireProtocol: 'openai-responses' })).url)
      .toBe(`https://api.acme.example/anthropic/v1/models?client_version=${codexPackage.version}`);
    expect(buildModelsFetchRequest(spec({ agent: 'codex' })).url)
      .toBe(`https://api.acme.example/anthropic/v1/models?client_version=${codexPackage.version}`);
    expect(buildModelsFetchRequest(spec({ agent: 'codex', wireProtocol: 'openai-chat' })).url)
      .toBe('https://api.acme.example/anthropic/v1/models');
    expect(buildModelsFetchRequest(spec({ agent: 'claude-code', wireProtocol: 'openai-responses' })).url)
      .toBe('https://api.acme.example/anthropic/v1/models');
  });

  it('does not rewrite an explicitly configured model catalog', () => {
    expect(buildModelsFetchRequest(spec({ agent: 'codex', wireProtocol: 'openai-responses',
      modelsUrl: 'https://api.acme.example/v1/models?tenant=test' })).url)
      .toBe('https://api.acme.example/v1/models?tenant=test');
  });

  it('falls back to the ordinary implicit catalog when the capability view is unavailable', async () => {
    const calls: string[] = [];
    const result = await fetchProviderModels(
      spec({ agent: 'codex', wireProtocol: 'openai-responses' }),
      async url => {
        calls.push(String(url));
        return calls.length === 1
          ? fakeResponse(404, '{}')
          : fakeResponse(200, '{"data":[{"id":"gpt-6.1-sol-oneai"}]}');
      },
    );
    expect(result).toMatchObject({ ok: true, models: [{ id: 'gpt-6.1-sol-oneai' }] });
    expect(calls).toEqual([
      `https://api.acme.example/anthropic/v1/models?client_version=${codexPackage.version}`,
      'https://api.acme.example/anthropic/v1/models',
    ]);
  });
});

it.each(['claude-code', 'codex', 'pi'] as const)('discovers Copilot models independently of the %s inference API', async agent => {
  const result = await fetchProviderModels(spec({ agent,
    baseUrl: 'https://api.enterprise.githubcopilot.com',
    modelsUrl: 'https://api.enterprise.githubcopilot.com/v1/models',
    wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : agent === 'codex' ? 'openai-responses' : 'openai-chat',
  }), async (url, init) => {
    expect(String(url)).toBe('https://api.enterprise.githubcopilot.com/models');
    const headers = new Headers(init?.headers);
    expect(headers.get('copilot-integration-id')).toBe('vscode-chat');
    expect(headers.get('authorization')).toBe('Bearer sk-test');
    expect(headers.has('x-api-key')).toBe(false);
    expect(headers.has('anthropic-version')).toBe(false);
    return fakeResponse(200, '{"data":[{"id":"future-account-model"}]}');
  });
  expect(result).toMatchObject({ ok: true, models: [{ id: 'future-account-model' }] });
});

it.each(['https://api.individual.githubcopilot.com.evil.test', 'https://custom.example'])('keeps custom discovery semantics at %s', baseUrl => {
  const request = buildModelsFetchRequest(spec({ baseUrl }));
  expect(request.url).toBe(`${baseUrl}/v1/models`);
  expect(new Headers(request.init.headers).has('copilot-integration-id')).toBe(false);
});

describe('Token Rhythm discovery reads', () => {
  it('shares only the equivalent Codex/Pi HTTP read while issuing independent agent receipts', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(p => p.id === 'tokenrhythm')!;
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const requests = agents.map(agent => spec({ ...preset.runtimes[agent], agent }));
    const transport = vi.fn<typeof fetch>(async () => fakeResponse(200, JSON.stringify({ data: [{
      id: 'future-model', owned_by: 'fake-source', magpie_label: 'Model · fake-source',
    }] })));
    const results = await Promise.all(requests.map(request => fetchProviderModels(request, transport)));
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls.map(([, init]) => new Headers(init?.headers).has('anthropic-version')).sort()).toEqual([false, true]);
    const snapshots = new Set<string>();
    results.forEach((result, index) => {
      expect(result.ok).toBe(true);
      const model = result.models![0];
      snapshots.add(model.discoverySnapshotId!);
      const { url, init } = buildModelsFetchRequest(requests[index]);
      const signature = modelSourceRequestSignature(url, init);
      expect(acceptsModelSourceSnapshot(model.id, model.discoveredSource, 'new', agents[index], signature)).toBe(true);
      expect(acceptsModelSourceSnapshot(model.id, model.discoveredSource, 'new', agents[(index + 1) % agents.length], signature)).toBe(false);
    });
    expect(snapshots.size).toBe(3);
    expect(results[1].models).not.toBe(results[2].models);
    await fetchProviderModels(requests[2], transport);
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('separates credentials, effective headers, redirect policies and owner transports', async () => {
    const request = spec({ agent: 'pi', baseUrl: 'https://tokenrhythm.studio/v1',
      modelsUrl: 'https://tokenrhythm.studio/v1/models', wireProtocol: 'openai-chat' });
    const transport = vi.fn<typeof fetch>(async () => fakeResponse(200, '{"data":[{"id":"future-model"}]}'));
    const otherOwner = vi.fn<typeof fetch>(async () => fakeResponse(200, '{"data":[{"id":"future-model"}]}'));
    const results = await Promise.all([
      fetchProviderModels(request, transport),
      fetchProviderModels({ ...request, agent: 'codex', wireProtocol: 'openai-responses' }, transport),
      fetchProviderModels({ ...request, apiKey: 'other-fake-key' }, transport),
      fetchProviderModels({ ...request, headers: { 'X-Account': 'other' } }, transport),
      fetchProviderModels({ ...request, redirect: 'error' }, transport),
      fetchProviderModels(request, otherOwner),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(transport).toHaveBeenCalledTimes(4);
    expect(otherOwner).toHaveBeenCalledOnce();
  });

  it.each(['https://tokenrhythm.studio/v1/models?view=chat', 'https://tokenrhythm.studio.evil.test/v1/models',
    'https://custom.example/v1/models'])('does not merge a custom or filtered view at %s', async modelsUrl => {
    const request = spec({ agent: 'pi', baseUrl: new URL(modelsUrl).origin + '/v1', modelsUrl, wireProtocol: 'openai-chat' });
    const transport = vi.fn<typeof fetch>(async () => fakeResponse(200, '{"data":[{"id":"future-model"}]}'));
    expect((await Promise.all([fetchProviderModels(request, transport), fetchProviderModels(request, transport)]))
      .every(result => result.ok)).toBe(true);
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('import discovery limits', () => {
  it('coalesces concurrent Hinoki reads without sharing agent provenance', async () => {
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const request = spec({ baseUrl: 'https://inference.hinoki.security/v1',
      modelsUrl: 'https://inference.hinoki.security/v1/models', wireProtocol: 'openai-chat' });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fetcher = vi.fn(async () => {
      await gate;
      return fakeResponse(200, JSON.stringify({ data: [{ id: 'future-model',
        owned_by: 'fake-source', magpie_label: 'Model · fake-source' }] }));
    });
    const pending = agents.map(agent => fetchProviderModels({ ...request, agent }, fetcher));
    await Promise.resolve();
    expect(fetcher).toHaveBeenCalledOnce();
    release();
    const results = await Promise.all(pending);
    const { url, init } = buildModelsFetchRequest(request);
    const signature = modelSourceRequestSignature(url, init);
    const snapshotIds = new Set<string>();
    results.forEach((result, index) => {
      expect(result.ok).toBe(true);
      const model = result.models![0];
      expect(model.id).toBe('future-model');
      snapshotIds.add(model.discoverySnapshotId!);
      expect(acceptsModelSourceSnapshot(model.id, model.discoveredSource, 'new', agents[index], signature)).toBe(true);
      expect(acceptsModelSourceSnapshot(model.id, model.discoveredSource, 'new', agents[(index + 1) % agents.length], signature)).toBe(false);
    });
    expect(snapshotIds.size).toBe(3);
    expect(results[0].models).not.toBe(results[1].models);
    expect(results[0].models![0]).not.toBe(results[1].models![0]);
  });

  it('isolates Hinoki reads by credentials, headers, redirect policy, view and transport', async () => {
    const request = spec({ agent: 'pi', baseUrl: 'https://inference.hinoki.security/v1',
      modelsUrl: 'https://inference.hinoki.security/v1/models', wireProtocol: 'openai-chat' });
    const fetcher = vi.fn(async () => fakeResponse(200, '{"data":[{"id":"future-model"}]}'));
    const otherOwner = vi.fn(async () => fakeResponse(200, '{"data":[{"id":"future-model"}]}'));
    const results = await Promise.all([
      fetchProviderModels(request, fetcher),
      fetchProviderModels({ ...request, apiKey: 'sk-other-fake' }, fetcher),
      fetchProviderModels({ ...request, headers: { 'X-Account': 'other-fake' } }, fetcher),
      fetchProviderModels({ ...request, redirect: 'error' }, fetcher),
      fetchProviderModels({ ...request, modelsUrl: request.modelsUrl + '?filter=chat' }, fetcher),
      fetchProviderModels({ ...request, wireProtocol: 'anthropic-messages' }, fetcher),
      fetchProviderModels(request, otherOwner),
    ]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(6);
    expect(otherOwner).toHaveBeenCalledOnce();
    const before = fetcher.mock.calls.length;
    expect(await fetchProviderModels({ ...request, authMethod: 'none' }, fetcher)).toMatchObject({ ok: false });
    expect(fetcher).toHaveBeenCalledTimes(before);
  });

  it.each(['network', 'http', 'invalid-json', 'business-error', 'empty'] as const)
  ('releases shared Hinoki %s reads and keeps failures distinct from empty success', async kind => {
    const request = spec({ baseUrl: 'https://inference.hinoki.security/v1',
      modelsUrl: 'https://inference.hinoki.security/v1/models', wireProtocol: 'openai-chat' });
    let recovered = false;
    const fetcher = vi.fn(async () => {
      if (recovered) return fakeResponse(200, '{"data":[{"id":"recovered"}]}');
      if (kind === 'network') throw new TypeError('fake network failure');
      return fakeResponse(kind === 'http' ? 401 : 200, kind === 'invalid-json' ? 'not-json'
        : JSON.stringify(kind === 'business-error' ? { error: 'fake invalid key', data: [] } : { data: [] }));
    });
    const results = await Promise.all((['claude-code', 'codex', 'pi'] as const)
      .map(agent => fetchProviderModels({ ...request, agent }, fetcher)));
    expect(fetcher).toHaveBeenCalledOnce();
    expect(results.every(result => result.ok === (kind === 'empty'))).toBe(true);
    if (kind === 'http') expect(results.every(result => result.status === 401)).toBe(true);
    if (kind === 'empty') expect(results.map(result => result.models)).toEqual([[], [], []]);
    recovered = true;
    expect(await fetchProviderModels({ ...request, agent: 'pi' }, fetcher))
      .toMatchObject({ ok: true, models: [{ id: 'recovered' }] });
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)
  ('keeps Hinoki %s discovery authenticated and distinguishes empty from failure', async agent => {
    const request = spec({ agent, baseUrl: 'https://inference.hinoki.security/v1',
      modelsUrl: 'https://inference.hinoki.security/v1/models', wireProtocol: 'openai-chat' });
    for (const [status, body, ok] of [
      [200, { data: [{ id: 'hinoki-offensive' }, { id: 'future-model' }] }, true],
      [200, { data: [] }, true],
      [200, { data: [{}] }, false],
      [200, { error: { message: 'invalid key' }, data: [] }, false],
      [401, { error: { message: 'invalid key' } }, false],
    ] as const) {
      const result = await fetchProviderModels(request, async (url, init) => {
        expect(url).toBe(request.modelsUrl);
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer sk-test');
        expect(headers.has('x-api-key') || headers.has('anthropic-version')).toBe(false);
        return fakeResponse(status, JSON.stringify(body));
      });
      expect(result.ok).toBe(ok);
      if (ok) expect(result.models?.map(m => m.id)).toEqual('data' in body ? body.data.map(m => 'id' in m ? m.id : undefined) : []);
    }
    for (const modelsUrl of [request.modelsUrl + '?filter=chat', 'https://inference.hinoki.security.evil.test/v1/models']) {
      expect(await fetchProviderModels({ ...request, baseUrl: new URL(modelsUrl).origin + '/v1', modelsUrl },
        async () => fakeResponse(200, '{"data":[]}'))).toMatchObject({ ok: false });
    }
  });
  it.each(['claude-code', 'codex', 'pi'] as const)
  ('recognizes an empty Magpie catalog for %s without sending credentials to hello', async agent => {
    const result = await fetchProviderModels(spec({ agent,
      baseUrl: agent === 'claude-code' ? 'http://127.0.0.1:3425' : 'http://127.0.0.1:3425/v1',
    }), async (url, init) => {
      if (url === 'http://127.0.0.1:3425/v1/models') {
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-test');
        return fakeResponse(200, JSON.stringify({ object: 'list', data: [] }));
      }
      expect(url).toBe('http://127.0.0.1:3425/api/hello');
      expect(init?.headers).toBeUndefined();
      expect(init?.redirect).toBe('error');
      return fakeResponse(200, JSON.stringify({ name: 'magpie' }));
    });
    expect(result).toEqual({ ok: true, models: [], complete: true });
  });

  it.each([
    { data: [{}] }, { models: [] }, { error: 'unavailable', data: [] },
    { error_code: 401, data: [] },
  ])('does not identify malformed or business-error empty catalogs as Magpie: %j', async body => {
    const fetcher = vi.fn(async () => fakeResponse(200, JSON.stringify(body)));
    expect(await fetchProviderModels(spec({ baseUrl: 'http://127.0.0.1:3425/v1' }), fetcher))
      .toMatchObject({ ok: false });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([
    { status: 200, body: { name: 'other' } },
    { status: 401, body: { name: 'magpie' } },
    { status: 200, body: { name: 'magpie', error: 'unavailable' } },
  ])('keeps an unconfirmed gateway empty response conservative: %j', async hello => {
    expect(await fetchProviderModels(spec({ baseUrl: 'https://relay.example/v1' }), async url =>
      fakeResponse(String(url).endsWith('/api/hello') ? hello.status : 200,
        JSON.stringify(String(url).endsWith('/api/hello') ? hello.body : { data: [] }))))
      .toMatchObject({ ok: false });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)
  ('accepts an empty official Ollama Cloud catalog for %s without a caller opt-in', async agent => {
    const request = spec({ agent, baseUrl: agent === 'claude-code' ? 'https://ollama.com' : 'https://ollama.com/v1',
      modelsUrl: 'https://ollama.com/v1/models',
      wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-chat' });
    expect(request.allowEmpty).toBeUndefined();
    const result = await fetchProviderModels(request, async (url, init) => {
      expect(url).toBe('https://ollama.com/v1/models');
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer sk-test');
      return fakeResponse(200, JSON.stringify({ object: 'list', data: [] }));
    });
    expect(result).toEqual({ ok: true, models: [], complete: true });
  });

  it.each([{}, { data: [{}] }, { data: [null] }, { data: [{ id: '' }] }, { models: [] },
    { error: 'invalid key' }, { error: 'invalid key', data: [] },
    { error: { message: 'service unavailable' }, data: [] }])
  ('does not turn an Ollama Cloud malformed or business-error response into empty success: %j', async body => {
    for (const allowEmpty of [undefined, true]) {
      const request = spec({ baseUrl: 'https://ollama.com/v1', modelsUrl: 'https://ollama.com/v1/models', allowEmpty });
      expect(await fetchProviderModels(request, async () => fakeResponse(200, JSON.stringify(body))))
        .toMatchObject({ ok: false, code: 'UNKNOWN', status: 200 });
    }
  });

  it('keeps Ollama Cloud HTTP errors and filtered/other-host empty views distinct', async () => {
    expect(await fetchProviderModels(spec({ baseUrl: 'https://ollama.com/v1', modelsUrl: 'https://ollama.com/v1/models' }),
      async () => fakeResponse(401, JSON.stringify({ error: 'invalid key', data: [] }))))
      .toMatchObject({ ok: false, status: 401 });
    for (const modelsUrl of ['https://ollama.com/v1/models?filter=chat', 'https://relay.example/v1/models']) {
      expect(await fetchProviderModels(spec({ baseUrl: new URL(modelsUrl).origin + '/v1', modelsUrl }),
        async () => fakeResponse(200, JSON.stringify({ data: [] }))))
        .toMatchObject({ ok: false, code: 'UNKNOWN', status: 200 });
    }
  });

  it.each(['claude-code', 'codex', 'pi'] as const)
  ('keeps the Voight public catalog distinct from %s account inventory', async agent => {
    const preset = BUNDLED_CATALOG.presets!.find(candidate => candidate.id === 'voight')!;
    const runtime = preset.runtimes[agent]!;
    const request = spec({ agent, ...runtime });
    for (const ids of [[], ['qwen/public-model']]) {
      const fetcher = vi.fn(async () => Response.json({
        object: 'list', data: ids.map(id => ({ id })),
      }));
      const result = await fetchProviderModels(request, fetcher);
      expect(result).toMatchObject({ ok: true, complete: false, models: ids.map(id => ({ id })) });
      expect(result.models).toHaveLength(ids.length);
      expect(fetcher).toHaveBeenCalledExactlyOnceWith(runtime.modelsUrl, expect.anything());
    }
  });

  it('rejects failed, malformed and filtered Voight listings without accepting an empty account inventory', async () => {
    const origin = 'https://gateway.voight.xyz';
    const request = spec({ agent: 'pi', baseUrl: origin + '/v1', modelsUrl: origin + '/v1/models' });
    for (const body of [
      { object: 'list', data: [], error: { message: 'unavailable' } },
      { object: 'list', data: [], error_code: 401 },
      { object: 'list', data: [{}] },
      { data: [] },
    ]) {
      expect(await fetchProviderModels(request, async () => Response.json(body)))
        .toMatchObject({ ok: false, status: 200 });
    }
    expect(await fetchProviderModels(request, async () => Response.json({ error: 'invalid key' }, { status: 401 })))
      .toMatchObject({ ok: false, status: 401 });
    const filteredUrl = origin + '/v1/models?filter=chat';
    const filtered = vi.fn(async () => Response.json({ object: 'list', data: [] }));
    expect(await fetchProviderModels({ ...request, modelsUrl: filteredUrl }, filtered)).toMatchObject({ ok: false });
    expect(filtered).toHaveBeenCalledExactlyOnceWith(filteredUrl, expect.anything());
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('treats Arka discovery as public in %s', async agent => {
    const runtime = BUNDLED_CATALOG.presets!.find(preset => preset.id === 'builditomi')!.runtimes[agent]!;
    const model = 'arka-1.3-max';
    const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      fakeResponse(200, JSON.stringify({ object: 'list', data: [{ id: model }] })));

    expect(await fetchProviderModels(spec({ agent, ...runtime }), fetcher)).toMatchObject({
      ok: true, complete: false, models: [{ id: model }],
    });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith('https://api.builditomi.com/v1/models', expect.anything());
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer sk-test');
  });

  it.each([
    [200, { object: 'list', data: [] }, true],
    [200, { object: 'list', data: [], error: { code: 'invalid_api_key' } }, false],
    [200, { object: 'list', data: [{}] }, false],
    [401, { error: { code: 'invalid_api_key' } }, false],
  ])('distinguishes an empty Arka catalogue from errors (%i %j)', async (status, body, ok) => {
    const fetcher = vi.fn(async () => fakeResponse(status, JSON.stringify(body)));
    const route = spec({ agent: 'pi', baseUrl: 'https://api.builditomi.com/v1', wireProtocol: 'openai-chat' });

    expect(await fetchProviderModels(route, fetcher)).toMatchObject(
      ok ? { ok: true, complete: false, models: [] } : { ok: false },
    );
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('keeps ModelScope public discovery separate from %s account inventory', async agent => {
    const runtime = BUNDLED_CATALOG.presets!.find(preset => preset.id === 'modelscope')!.runtimes[agent]!;
    const url = 'https://api-inference.modelscope.cn/v1/models';
    const model = 'Qwen/Qwen3.8-27B';
    const fetcher = vi.fn(async (_url: unknown, _init?: RequestInit) =>
      fakeResponse(200, JSON.stringify({ object: 'list', data: [{ id: model }] })));
    expect(await fetchProviderModels(spec({ agent, ...runtime }), fetcher)).toMatchObject({
      ok: true, complete: false, models: [{ id: model }],
    });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(fetcher.mock.calls[0]?.[0]).toBe(url);
    expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer sk-test');
  });

  it.each([
    [200, { object: 'list', data: [] }, true],
    [200, { object: 'list', data: [], error_code: 9 }, false],
    [200, { data: [] }, false],
    [401, { error: 'invalid token' }, false],
  ])('distinguishes ModelScope empty inventory from errors (%i %j)', async (status, body, ok) => {
    const fetcher = vi.fn(async () => fakeResponse(status, JSON.stringify(body)));
    const route = spec({ agent: 'pi', baseUrl: 'https://api-inference.modelscope.cn/v1', wireProtocol: 'openai-chat' });
    const result = await fetchProviderModels(route, fetcher);
    expect(result).toMatchObject(ok ? { ok: true, complete: false, models: [] } : { ok: false });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('applies Voight catalog semantics to the requested origin after rejecting a cross-origin override', async () => {
    const official = 'https://gateway.voight.xyz/v1/models';
    const custom = 'https://tenant.gateway.voight.xyz/v1/models';
    const fetcher = vi.fn(async (_url: unknown) => Response.json({ object: 'list', data: [] }));
    expect(await fetchProviderModels(spec({
      agent: 'pi', baseUrl: 'https://gateway.voight.xyz/v1', modelsUrl: custom,
    }), fetcher)).toMatchObject({ ok: true, complete: false, models: [] });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(official, expect.anything());

    fetcher.mockClear();
    expect(await fetchProviderModels(spec({
      agent: 'pi', baseUrl: 'https://tenant.gateway.voight.xyz/v1', modelsUrl: official,
    }), fetcher)).toMatchObject({ ok: false });
    expect(fetcher).toHaveBeenNthCalledWith(1, custom, expect.anything());
    expect(fetcher.mock.calls.every(([url]) => new URL(String(url)).origin === 'https://tenant.gateway.voight.xyz'))
      .toBe(true);
  });

  it('distinguishes an empty OpenHubs account inventory from HTTP 200 business failures', async () => {
    const request = spec({ agent: 'pi', baseUrl: 'https://openhubs.zhidemai.com/v1',
      modelsUrl: 'https://openhubs.zhidemai.com/v1/models', wireProtocol: 'openai-chat', allowEmpty: true });
    for (const body of [{ error_code: 0, data: [] }, { error_code: 401, data: [] }, { error: { message: 'invalid key' }, data: [] }]) {
      const result = await fetchProviderModels(request, async (_url, init) => {
        const headers = new Headers(init?.headers);
        expect(headers.get('authorization')).toBe('Bearer sk-test');
        expect(headers.has('anthropic-version')).toBe(false);
        return fakeResponse(200, JSON.stringify(body));
      });
      expect(result.ok).toBe(body.error_code === 0);
      if (result.ok) expect(result.models).toEqual([]);
    }
  });
  it('passes redirect rejection with all credentials to the transport', async () => {
    const fetcher = vi.fn(async (_url, init) => {
      expect(init.redirect).toBe('error');
      expect(init.headers).toMatchObject({ 'x-api-key': 'sk-test', 'x-secret': 'fake-secret' });
      throw new TypeError('redirect rejected');
    });
    expect(await fetchProviderModels(spec({ redirect: 'error', headers: { 'X-Secret': 'fake-secret' } }), fetcher)).toMatchObject({ ok: false });
    expect(fetcher).toHaveBeenCalledOnce();
  });

  it.each([200, 400])('cancels oversized streamed %i responses even with a false content length', async (status) => {
    const cancel = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      pull(controller) { controller.enqueue(new Uint8Array(9)); },
      cancel,
    });
    const response = new Response(body, { status, headers: { 'content-length': '1' } });
    const result = await fetchProviderModels(spec({ responseByteLimit: 16 }), vi.fn(async () => response));
    expect(result.ok).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('rejects oversized declared bodies without reading and accepts bounded JSON', async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({ cancel }), { headers: { 'content-length': '100' } });
    expect((await fetchProviderModels(spec({ responseByteLimit: 32 }), vi.fn(async () => response))).ok).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(await fetchProviderModels(spec({ responseByteLimit: 32 }), vi.fn(async () => fakeResponse(200, '{"data":["model"]}')))).toMatchObject({ ok: true, models: [{ id: 'model' }] });
  });
});

describe('buildModelsFetchRequest', () => {
  it('discovers ElevenLabs speech capabilities through the existing custom-header connection', async () => {
    const result = await fetchProviderModels(spec({ agent: 'codex', apiKey: undefined,
      baseUrl: 'https://api.elevenlabs.io/v1', headers: { 'xi-api-key': 'fake-elevenlabs-key' },
    }), async (url, init) => {
      expect(url).toBe('https://api.elevenlabs.io/v1/models');
      expect(init?.headers).toEqual({ 'xi-api-key': 'fake-elevenlabs-key' });
      return fakeResponse(200, JSON.stringify([
        { model_id: 'eleven_multilingual_v2', name: 'Eleven Multilingual v2', can_do_text_to_speech: true },
        { model_id: 'voice-conversion', can_do_text_to_speech: false, can_do_voice_conversion: true },
      ]));
    });
    expect(result).toMatchObject({ ok: true, models: [
      { id: 'eleven_multilingual_v2', discoveredMetadata: { mode: 'audio_speech' } },
      { id: 'voice-conversion', discoveredMetadata: { mode: 'other' } },
    ] });
  });

  it('discovers Sub2API Codex capabilities at the backend path', async () => {
    const result = await fetchProviderModels(spec({ agent: 'codex',
      baseUrl: 'https://sub2api.example/backend-api/codex', wireProtocol: 'openai-responses',
    }), async (url, init) => {
      expect(url).toBe(`https://sub2api.example/backend-api/codex/models?client_version=${codexPackage.version}`);
      expect(init?.headers).toMatchObject({ authorization: 'Bearer sk-test' });
      return fakeResponse(200, JSON.stringify({ models: [{ slug: 'gpt-6-sol',
        supported_reasoning_levels: [{ effort: 'high' }, { effort: 'max' }], default_reasoning_level: 'high',
      }] }));
    });
    expect(result).toMatchObject({ ok: true, models: [{ id: 'gpt-6-sol',
      discoveredMetadata: { efforts: ['high', 'max'], defaultEffort: 'high' },
    }] });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('uses the complete OpenRouter catalog for %s without Anthropic ID rewriting', async (agent) => {
    const request = buildModelsFetchRequest(spec({
      agent,
      baseUrl: agent === 'claude-code' ? 'https://openrouter.ai/api' : 'https://openrouter.ai/api/v1',
      headers: { 'anthropic-version': '2023-06-01', 'x-api-key': 'old-test-key' },
    }));
    expect(request.url).toBe('https://openrouter.ai/api/v1/models');
    expect(request.init.headers).toEqual({ authorization: 'Bearer sk-test' });
    const result = await fetchProviderModels(spec({ agent, baseUrl: 'https://openrouter.ai/api' }),
      async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        return fakeResponse(200, JSON.stringify({ data: headers['anthropic-version']
          ? [{ id: 'anthropic/openai/model[1m]' }]
          : [{ id: 'openai/model', architecture: { input_modalities: ['text', 'image'], output_modalities: ['text'] }, pricing: { prompt: '0.000001', completion: '0.000002' } }] }));
      });
    expect(result.models?.[0]).toMatchObject({ id: 'openai/model', discoveredCost: { input: 1, output: 2 },
      discoveredMetadata: { supportsImageInput: true } });
  });
  it.each(
    (['baseUrl', 'modelsUrl'] as const).flatMap((field) =>
      ['user@', ':secret@', 'user:secret@', 'us%65r:s%65cret@'].map((userinfo) => ({
        field,
        userinfo,
      })),
    ),
  )('rejects credentials in $field before building a request: $userinfo', ({ field, userinfo }) => {
    expect(() =>
      buildModelsFetchRequest(
        spec({
          [field]: `https://${userinfo}api.acme.example/anthropic/v1/models`,
        }),
      ),
    ).toThrow('model discovery requires HTTP(S) URLs without embedded credentials');
  });

  it('derives {base}/v1/models for non-/vN baseUrl; appends /models when baseUrl ends with /vN', () => {
    expect(buildModelsFetchRequest(spec()).url).toBe(
      'https://api.acme.example/anthropic/v1/models',
    );
    expect(
      buildModelsFetchRequest(spec({ agent: 'codex', baseUrl: 'https://openrouter.ai/api/v1' }))
        .url,
    ).toBe('https://openrouter.ai/api/v1/models');
  });

  it('preserves base URL query parameters while appending the discovery pathname', () => {
    expect(
      buildModelsFetchRequest(
        spec({ agent: 'codex', baseUrl: 'https://openrouter.ai/api/v1?tenant=a#ignored' }),
      ).url,
    ).toBe('https://openrouter.ai/api/v1/models?tenant=a');
  });

  it('explicit modelsUrl wins over derivation only when same-host as baseUrl', () => {
    expect(
      buildModelsFetchRequest(
        spec({
          baseUrl: 'https://api.moonshot.cn/anthropic',
          modelsUrl: 'https://api.moonshot.cn/v1/models',
        }),
      ).url,
    ).toBe('https://api.moonshot.cn/v1/models');
    expect(
      buildModelsFetchRequest(spec({ modelsUrl: 'https://api.moonshot.cn/v1/models' })).url,
    ).toBe('https://api.acme.example/anthropic/v1/models');
    expect(buildModelsFetchRequest(spec({ catalogPresetId: 'sub2api',
      modelsUrl: 'https://catalog.example/v1/models?client_version=0.147.0&tenant=a' })).url)
      .toBe('https://api.acme.example/anthropic/v1/models');
    expect(buildModelsFetchRequest(spec({ catalogPresetId: 'sub2api',
      modelsUrl: 'https://previous.example/v1/models?client_version=0.147.0' })).url)
      .toBe('https://api.acme.example/anthropic/v1/models');
  });

  it('uses the stored modelsUrl of a customized preset connection', () => {
    const provider = buildUserProvider({
      id: 'openrouter-proxy',
      name: 'OpenRouter proxy',
      runtimes: { pi: {
        baseUrl: 'https://proxy.example/v1',
        wireProtocol: 'openai-chat',
        catalogPresetId: 'openrouter',
        modelsUrl: 'https://proxy.example/v1/catalog/models',
        models: [{ id: 'custom-model', name: 'Custom Model' }],
      } },
    }, { presets: BUNDLED_CATALOG.presets });
    const route = provider.routing.pi!;
    expect(buildModelsFetchRequest(spec({
      agent: 'pi', baseUrl: route.upstream, modelsUrl: route.modelsUrl ?? null,
      wireProtocol: route.wireProtocol,
    })).url).toBe('https://proxy.example/v1/catalog/models');
  });

  it('keeps the preset models URL for stored Kimi base URLs with an empty query, empty fragment, extra slash, or dot segment', async () => {
    for (const baseUrl of [
      'https://api.moonshot.cn/anthropic#',
      'https://api.moonshot.cn/anthropic?',
      'https:///api.moonshot.cn/anthropic',
      'https://api.moonshot.cn/anthropic/.',
    ]) {
      const provider = buildUserProvider({
        id: 'moonshot-kimi-cn',
        name: 'Kimi',
        runtimes: { 'claude-code': {
          baseUrl,
          catalogPresetId: 'moonshot-kimi-cn',
          models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
        } },
      }, { presets: BUNDLED_CATALOG.presets });
      const route = provider.routing['claude-code']!;
      const seen: string[] = [];
      const result = await fetchProviderModels(spec({
        agent: 'claude-code', baseUrl: route.upstream, modelsUrl: route.modelsUrl ?? null,
        wireProtocol: route.wireProtocol,
      }), async url => {
        seen.push(String(url));
        return String(url) === 'https://api.moonshot.cn/v1/models'
          ? fakeResponse(200, JSON.stringify({ data: [{ id: 'kimi-k3' }] }))
          : fakeResponse(404, '{}');
      });
      expect(result, baseUrl).toMatchObject({ ok: true, models: [{ id: 'kimi-k3' }] });
      expect(seen, baseUrl).toEqual(['https://api.moonshot.cn/v1/models']);
    }
  });

  it('cc wire sends anthropic-version + x-api-key + Bearer; codex wire sends Bearer only', () => {
    const cc = buildModelsFetchRequest(
      spec({
        headers: {
          Authorization: 'Bearer stale',
          'X-API-Key': 'stale',
          'x-extra': '1',
        },
      }),
    ).init.headers as Record<string, string>;
    expect(cc['anthropic-version']).toBe('2023-06-01');
    expect(cc['x-api-key']).toBe('sk-test');
    expect(cc['authorization']).toBe('Bearer sk-test');
    expect(cc.Authorization).toBeUndefined();
    expect(cc['X-API-Key']).toBeUndefined();
    expect(cc['x-extra']).toBe('1');

    const codex = buildModelsFetchRequest(spec({ agent: 'codex' })).init.headers as Record<
      string,
      string
    >;
    expect(codex['anthropic-version']).toBeUndefined();
    expect(codex['x-api-key']).toBeUndefined();
    expect(codex['authorization']).toBe('Bearer sk-test');
  });

  it('Codex Anthropic Messages bridge sends provider-owned x-api-key and Bearer', () => {
    const headers = buildModelsFetchRequest(
      spec({
        agent: 'codex',
        wireProtocol: 'anthropic-messages',
        baseUrl: 'https://api.anthropic.com',
        headers: { 'Anthropic-Version': 'custom-version' },
      }),
    ).init.headers as Record<string, string>;
    expect(headers['anthropic-version']).toBe('custom-version');
    expect(headers['Anthropic-Version']).toBeUndefined();
    expect(headers['x-api-key']).toBe('sk-test');
    expect(headers.authorization).toBe('Bearer sk-test');
  });

  it('omits auth headers without apiKey and keeps custom headers', () => {
    const h = buildModelsFetchRequest(spec({ apiKey: null, headers: { 'x-extra': '1' } })).init
      .headers as Record<string, string>;
    expect(h['x-api-key']).toBeUndefined();
    expect(h['authorization']).toBeUndefined();
    expect(h['x-extra']).toBe('1');
  });

  it.each(['none', 'oauth'] as const)(
    'strips legacy credential headers for %s auth even without an apiKey',
    (authMethod) => {
      const h = buildModelsFetchRequest(
        spec({
          authMethod,
          apiKey: null,
          headers: {
            Authorization: 'Bearer legacy',
            'X-API-Key': 'legacy',
            'x-extra': '1',
          },
        }),
      ).init.headers as Record<string, string>;

      expect(h.Authorization).toBeUndefined();
      expect(h['X-API-Key']).toBeUndefined();
      expect(h.authorization).toBeUndefined();
      expect(h['x-api-key']).toBeUndefined();
      expect(h['x-extra']).toBe('1');
    },
  );
});

describe('fetchProviderModels', () => {
  it.each(
    (['baseUrl', 'modelsUrl'] as const).flatMap((field) =>
      ['user@', ':secret@', 'user:secret@', 'us%65r:s%65cret@'].map((userinfo) => ({
        field,
        userinfo,
      })),
    ),
  )(
    'does not dispatch a request with credentials in $field: $userinfo',
    async ({ field, userinfo }) => {
      const fetchImpl = vi.fn<typeof fetch>();
      const result = await fetchProviderModels(
        spec({
          [field]: `https://${userinfo}api.acme.example/anthropic/v1/models`,
          authMethod: 'apiKey',
        }),
        fetchImpl,
      );
      expect(result).toEqual({
        ok: false,
        code: 'UNKNOWN',
        detail: 'model discovery requires HTTP(S) URLs without embedded credentials',
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      baseUrl: 'https://remote.example/v1',
      modelsUrl: null,
    },
    {
      baseUrl: 'http://127.0.0.1:4000/v1',
      modelsUrl: 'https://remote.example/v1/models',
    },
  ])('returns a structured failure for non-loopback no-auth discovery: %j', async (urls) => {
    const fetchImpl = vi.fn<typeof fetch>();
    const result = await fetchProviderModels(
      spec({
        ...urls,
        authMethod: 'none',
        apiKey: null,
      }),
      fetchImpl,
    );

    expect(result).toEqual({
      ok: false,
      code: 'UNKNOWN',
      detail: 'no-auth provider model discovery requires loopback URLs',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('parses OpenAI {data:[{id}]} shape, preferring display_name/name for labels', async () => {
    const r = await fetchProviderModels(spec(), async () =>
      fakeResponse(
        200,
        JSON.stringify({
          data: [
            { id: 'kimi-k3', display_name: 'Kimi K3' },
            { id: 'kimi-k2.6', name: 'Kimi K2.6' },
            { id: 'kimi-k2.6' },
            { id: 'bare-id' },
          ],
        }),
      ),
    );
    expect(r.ok).toBe(true);
    expect(r.models).toEqual([
      { id: 'kimi-k3', name: 'Kimi K3', discoveredMetadata: { name: 'Kimi K3' } },
      { id: 'kimi-k2.6', name: 'Kimi K2.6', discoveredMetadata: { name: 'Kimi K2.6' } },
      { id: 'bare-id', name: 'bare-id', discoveredMetadata: {} },
    ]);
  });

  it('parses {models:[...]} and plain string-array shapes', async () => {
    const a = await fetchProviderModels(spec(), async () =>
      fakeResponse(200, JSON.stringify({ models: [{ id: 'm1' }] })),
    );
    expect(a.models).toEqual([{ id: 'm1', name: 'm1', discoveredMetadata: {} }]);

    const b = await fetchProviderModels(spec(), async () =>
      fakeResponse(200, JSON.stringify({ data: ['m1', 'm2'] })),
    );
    expect(b.models).toEqual([
      { id: 'm1', name: 'm1', discoveredMetadata: {} },
      { id: 'm2', name: 'm2', discoveredMetadata: {} },
    ]);
  });

  it('parses GLM Responses catalog entries keyed by slug', async () => {
    const result = await fetchProviderModels(spec({ agent: 'codex' }), async () =>
      fakeResponse(
        200,
        JSON.stringify({
          models: [{ slug: 'glm-5.3', display_name: 'GLM-5.3', context_window: 202_752 }],
        }),
      ),
    );

    expect(result.models).toEqual([
      {
        id: 'glm-5.3',
        name: 'GLM-5.3',
        contextWindow: 202_752,
        discoveredMetadata: { name: 'GLM-5.3', contextWindow: 202_752 },
      },
    ]);
  });

  it('reports a missing Vertex models URL as a catalog endpoint error', async () => {
    const message = 'The requested URL /models was not found';
    const result = await fetchProviderModels(spec({
      agent: 'pi',
      catalogPresetId: 'google-vertex',
      wireProtocol: 'google-generative-ai',
      baseUrl: 'https://aiplatform.googleapis.com',
    }), async () => fakeResponse(404, message));
    expect(result).toMatchObject({ ok: false, code: 'ENDPOINT_NOT_FOUND', status: 404, detail: message });
  });

  it('classifies 401 as AUTH_INVALID with status', async () => {
    const r = await fetchProviderModels(spec(), async () =>
      fakeResponse(401, JSON.stringify({ error: { message: 'invalid api key' } })),
    );
    expect(r).toMatchObject({ ok: false, code: 'AUTH_INVALID', status: 401 });
  });

  it('classifies network failure as UPSTREAM_UNREACHABLE', async () => {
    const r = await fetchProviderModels(spec(), async () => {
      throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    });
    expect(r).toMatchObject({ ok: false, code: 'UPSTREAM_UNREACHABLE' });
  });

  it('returns non-ok UNKNOWN for 200 with unrecognized / empty payload', async () => {
    const empty = await fetchProviderModels(spec(), async () =>
      fakeResponse(200, JSON.stringify({ data: [] })),
    );
    expect(empty).toMatchObject({ ok: false, code: 'UNKNOWN' });
    const weird = await fetchProviderModels(spec(), async () => fakeResponse(200, '"not-a-list"'));
    expect(weird).toMatchObject({ ok: false, code: 'UNKNOWN' });
    const notJson = await fetchProviderModels(spec(), async () => fakeResponse(200, '<html>'));
    expect(notJson).toMatchObject({ ok: false, code: 'UNKNOWN' });
  });

  it('end-to-end asserts the request URL and auth headers reach fetch', async () => {
    let seenUrl = '';
    let seenHeaders: Record<string, string> = {};
    await fetchProviderModels(
      spec({
        baseUrl: 'https://api.moonshot.cn/anthropic',
        modelsUrl: 'https://api.moonshot.cn/v1/models',
      }),
      async (url, init) => {
        seenUrl = String(url);
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        return fakeResponse(200, JSON.stringify({ data: [{ id: 'kimi-k3' }] }));
      },
    );
    expect(seenUrl).toBe('https://api.moonshot.cn/v1/models');
    expect(seenHeaders['x-api-key']).toBe('sk-test');
    expect(seenHeaders['anthropic-version']).toBe('2023-06-01');
  });

  it('end-to-end Codex Anthropic discovery uses the Messages authentication headers', async () => {
    let seenHeaders: Record<string, string> = {};
    const result = await fetchProviderModels(
      spec({
        agent: 'codex',
        wireProtocol: 'anthropic-messages',
        baseUrl: 'https://api.anthropic.com',
      }),
      async (_url, init) => {
        seenHeaders = (init?.headers ?? {}) as Record<string, string>;
        return fakeResponse(200, JSON.stringify({ data: [{ id: 'claude-opus-5' }] }));
      },
    );
    expect(result.ok).toBe(true);
    expect(seenHeaders['x-api-key']).toBe('sk-test');
    expect(seenHeaders.authorization).toBe('Bearer sk-test');
    expect(seenHeaders['anthropic-version']).toBe('2023-06-01');
  });
});


describe('Vertex publisher model discovery', () => {
  const baseUrl = 'https://aiplatform.eu.rep.googleapis.com';
  const path = '/v1beta1/publishers/google/models';
  const google = { wireProtocol: 'google-generative-ai', authMethod: 'apiKey', baseUrl } as const;

  it('reads paged publisherModels at the explicitly configured URL', async () => {
    const modelsUrl = baseUrl + path + '?pageSize=4';
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      publisherModels: [
        { name: 'publishers/google/models/gemini-2.5-pro', displayName: 'Gemini Pro' },
        { name: 'publishers/google/models/text-embedding-005' },
        { name: 'publishers/google/models/gemini-embedding-001' },
        { name: 'publishers/other/models/gemini-invalid' },
      ], nextPageToken: 'page+2',
    })).mockResolvedValueOnce(Response.json({ publisherModels: [
      { name: 'publishers/google/models/gemini-2.5-flash' },
      { name: 'publishers/google/models/gemini' },
      { name: 'publishers/google/models/gemma-3', displayName: 'Gemini' },
      { name: 'publishers/google/models/gemini-invalid/extra' }, null,
    ] }));
    const result = await fetchProviderModels(spec({ ...google, modelsUrl }), fetcher);
    expect(result).toMatchObject({ ok: true, models: [
      { id: 'gemini-2.5-pro', name: 'Gemini Pro' },
      { id: 'gemini-2.5-flash', name: 'gemini-2.5-flash' },
      { id: 'gemini', name: 'gemini' },
    ] });
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([modelsUrl, modelsUrl + '&pageToken=page%2B2']);
  });

  it('keeps discovery on the configured origin and honors custom catalogs', () => {
    const url = (baseUrl: string, modelsUrl?: string) => buildModelsFetchRequest(spec({ ...google, baseUrl, modelsUrl })).url;
    expect(url('https://aiplatform.googleapis.com/v1')).toBe('https://aiplatform.googleapis.com' + path);
    expect(url('https://us-central1-aiplatform.googleapis.com/')).toBe('https://us-central1-aiplatform.googleapis.com' + path);
    expect(url(baseUrl, baseUrl + '/custom')).toBe(baseUrl + '/custom');
    expect(url(baseUrl, 'https://other.example/models')).toBe(baseUrl + path);
    expect(url(baseUrl + '.example')).toBe(baseUrl + '.example/models');
    expect(url(baseUrl + '/proxy')).toBe(baseUrl + '/proxy/models');
  });
});

it('discovers native Google models with Google auth and exact declared limits', async () => {
  const result = await fetchProviderModels(spec({ agent: 'pi', wireProtocol: 'google-generative-ai',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    headers: { authorization: 'Bearer stale', 'x-goog-api-key': 'stale' },
  }), async (url, init) => {
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(init?.headers).toEqual({ 'x-goog-api-key': 'sk-test' });
    return fakeResponse(200, JSON.stringify({ models: [{ name: 'models/new-gemini', displayName: 'New Gemini',
      supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1048576, outputTokenLimit: 65536 }] }));
  });
  expect(result).toMatchObject({ ok: true, models: [{ id: 'new-gemini', name: 'New Gemini', contextWindow: 1048576,
    discoveredMetadata: { contextWindow: 1048576, maxOutputTokens: 65536 } }] });
});


it('uses Bearer discovery for LongCat Messages without moving its inference endpoint', () => {
  const result = buildModelsFetchRequest(spec({ baseUrl: 'https://api.longcat.chat/anthropic',
    modelsUrl: 'https://api.longcat.chat/openai/v1/models', wireProtocol: 'anthropic-messages',
    headers: { 'anthropic-version': '2023-06-01', 'anthropic-beta': 'fixture-beta' } }));
  expect(result.url).toBe('https://api.longcat.chat/openai/v1/models');
  const headers = new Headers(result.init.headers);
  expect(headers.get('authorization')).toBe('Bearer sk-test');
  expect(headers.has('anthropic-version')).toBe(false);
  expect(headers.has('x-api-key')).toBe(false);
});


it('retains LongCat legacy header-only credentials when selecting its Bearer catalog', () => {
  const result = buildModelsFetchRequest(spec({ baseUrl: 'https://api.longcat.chat/anthropic',
    modelsUrl: 'https://api.longcat.chat/openai/v1/models', wireProtocol: 'anthropic-messages',
    apiKey: null, headers: { 'x-api-key': 'fixture-legacy-key' } }));
  const headers = new Headers(result.init.headers);
  expect(headers.get('authorization')).toBe('Bearer fixture-legacy-key');
  expect(headers.has('x-api-key')).toBe(false);
});

it.each(['claude-code', 'codex', 'pi'] as const)('discovers Google native catalog from a saved compatibility entry (%s)', agent => {
  const request = buildModelsFetchRequest(spec({ agent,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireProtocol: 'openai-chat' }));
  expect(request.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
  expect(request.init.headers).toMatchObject({ 'x-goog-api-key': 'sk-test' });
  expect(request.init.headers).not.toHaveProperty('anthropic-version');
});

it('does not rewrite private Google-compatible discovery or an explicit catalog', () => {
  expect(buildModelsFetchRequest(spec({ baseUrl: 'https://private.example/v1beta/openai', wireProtocol: 'openai-chat' })).url)
    .toBe('https://private.example/v1beta/openai/v1/models');
  expect(buildModelsFetchRequest(spec({ baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    modelsUrl: 'https://generativelanguage.googleapis.com/custom/models', wireProtocol: 'openai-chat' })).url)
    .toBe('https://generativelanguage.googleapis.com/custom/models');
});

 it('normalizes the real bundled Google discovery URL for all generated harnesses', async () => {
  const { BUNDLED_CATALOG } = await import('@cindy/model-providers');
  const preset = (BUNDLED_CATALOG.presets ?? []).find(p => p.id === 'google-gemini-api')!;
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    const runtime = preset.runtimes[agent]!;
    const request = buildModelsFetchRequest(spec({ agent, baseUrl: runtime.baseUrl,
      modelsUrl: runtime.modelsUrl, wireProtocol: runtime.wireProtocol }));
    expect(request.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(request.init.headers).toMatchObject({ 'x-goog-api-key': 'sk-test' });
  }
});

  it.each([404, 405])('falls back from an unavailable implicit manifest (%i) on the same authenticated endpoint', async status => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(fakeResponse(status, '{}'))
    .mockResolvedValueOnce(fakeResponse(200, '{"data":[{"id":"grok-4.7","reasoningEfforts":["low","high"]}]}'));
    const result = await fetchProviderModels(spec({ agent: 'codex', wireProtocol: 'openai-responses', baseUrl: 'https://relay.example/proxy/v1' }), fetcher);
  expect(result).toMatchObject({ ok: true, models: [{ id: 'grok-4.7', discoveredMetadata: { efforts: ['low', 'high'] } }] });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(fetcher.mock.calls[1][0]).toBe('https://relay.example/proxy/v1/models');
  expect(fetcher.mock.calls[1][1].headers).toEqual(fetcher.mock.calls[0][1].headers);
});

it.each([404, 405])('falls back from an explicit manifest after %i', async status => {
  const fetcher = vi.fn()
    .mockResolvedValueOnce(fakeResponse(status, '{}'))
    .mockResolvedValueOnce(fakeResponse(200, '{"data":[{"id":"grok-4.7","reasoningEfforts":["low","high"]}]}'));
  const modelsUrl = 'https://relay.example/proxy/v1/models?client_version=0.147.0&tenant=test';
  const result = await fetchProviderModels(spec({ agent: 'codex', wireProtocol: 'openai-responses',
    baseUrl: 'https://relay.example/proxy/v1', catalogPresetId: 'sub2api', modelsUrl }), fetcher);
  expect(result).toMatchObject({ ok: true, models: [{ id: 'grok-4.7', discoveredMetadata: { efforts: ['low', 'high'] } }] });
  expect(fetcher).toHaveBeenCalledTimes(2);
  expect(String(fetcher.mock.calls[0][0])).toBe(modelsUrl);
  expect(String(fetcher.mock.calls[1][0])).toBe('https://relay.example/proxy/v1/models?tenant=test');
  expect(fetcher.mock.calls[1][1].headers).toEqual(fetcher.mock.calls[0][1].headers);
});

it.each([401, 403, 429, 503])('does not disguise manifest authorization or availability failures (%i)', async status => {
  const fetcher = vi.fn(async () => fakeResponse(status, '{}'));
  const result = await fetchProviderModels(spec({ baseUrl: 'https://relay.example/v1', catalogPresetId: 'sub2api',
    modelsUrl: 'https://relay.example/v1/models?client_version=0.147.0' }), fetcher);
  expect(result.ok).toBe(false);
  expect(fetcher).toHaveBeenCalledOnce();
});

describe('ElevenLabs catalog authentication', () => {
  it('uses xi-api-key on the official endpoint even when stored in an Anthropic runtime', () => {
    const result = buildModelsFetchRequest(spec({
      baseUrl: 'https://api.elevenlabs.io/v1', apiKey: 'fake-eleven-key', authMethod: 'apiKey',
      headers: { Authorization: 'stale', 'X-Api-Key': 'stale', 'Xi-Api-Key': 'stale', 'anthropic-version': 'stale' },
    }));
    expect(result.url).toBe('https://api.elevenlabs.io/v1/models');
    expect(result.init.headers).toEqual({ 'xi-api-key': 'fake-eleven-key' });
  });

  it('does not guess ElevenLabs authentication for a custom host or leak a stale key in no-auth mode', () => {
    const custom = buildModelsFetchRequest(spec({ agent: 'codex', baseUrl: 'https://elevenlabs.example/v1', apiKey: 'fake-key' }));
    expect(custom.init.headers).toEqual({ authorization: 'Bearer fake-key' });
    const noAuth = buildModelsFetchRequest(spec({ baseUrl: 'https://api.elevenlabs.io/v1', apiKey: undefined, authMethod: 'none', headers: { 'Xi-Api-Key': 'stale' } }));
    expect(noAuth.init.headers).toEqual({});
  });
});

describe('Command Code public catalog', () => {
  const modelsUrl = 'https://api.commandcode.ai/provider/v1/models';

  it('returns only models served by each bundled runtime without claiming account inventory', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(entry => entry.id === 'command-code')!;
    const fetchImpl = vi.fn(async () => Response.json({ data: [
      { id: 'claude-sonnet-5-5', supported_endpoints: ['/messages'] },
      { id: 'vendor/chat-only', supported_endpoints: ['/chat/completions'] },
      { id: 'vendor/portable', supported_endpoints: ['/chat/completions', '/responses'] },
    ] }));
    const agents = ['claude-code', 'codex', 'pi'] as const;
    const results = await Promise.all(agents.map(agent => {
      const runtime = preset.runtimes[agent]!;
      return fetchProviderModels(spec({ agent, baseUrl: runtime.baseUrl, modelsUrl: runtime.modelsUrl,
        wireProtocol: runtime.wireProtocol }), fetchImpl);
    }));

    expect(results.map(result => ({
      ok: result.ok, complete: result.complete, ids: result.models?.map(model => model.id),
    }))).toEqual([
      { ok: true, complete: false, ids: ['claude-sonnet-5-5'] },
      { ok: true, complete: false, ids: ['vendor/portable'] },
      { ok: true, complete: false, ids: ['vendor/chat-only', 'vendor/portable'] },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('does not share a pending read across active owner generations', async () => {
    const owner = vi.spyOn(appSessionState, 'activeOwnerScopeKey').mockReturnValue('cloud:owner-a:1');
    const oldStarted = Promise.withResolvers<void>();
    const oldResponse = Promise.withResolvers<Response>();
    function response(id: string) {
      return Response.json({ data: [{ id, supported_endpoints: ['/messages'] }] });
    }
    const transport = vi.fn(async () => response('vendor/current-view'))
      .mockImplementationOnce(() => {
        oldStarted.resolve();
        return oldResponse.promise;
      });
    const request = spec({ baseUrl: 'https://api.commandcode.ai/provider', modelsUrl });
    try {
      const previous = fetchProviderModels(request, transport);
      await oldStarted.promise;
      owner.mockReturnValue('cloud:owner-b:2');
      const current = fetchProviderModels(request, transport);
      oldResponse.resolve(response('vendor/previous-view'));
      const [, result] = await Promise.all([previous, current]);
      expect(transport).toHaveBeenCalledTimes(2);
      expect(result.models?.map(model => model.id)).toEqual(['vendor/current-view']);
    } finally {
      owner.mockRestore();
    }
  });

  it('distinguishes an empty protocol view from a malformed or failed catalog', async () => {
    const input = spec({ baseUrl: 'https://api.commandcode.ai/provider', modelsUrl });
    for (const data of [[], [{ id: 'vendor/chat-only', supported_endpoints: ['/chat/completions'] }]]) {
      const result = await fetchProviderModels(input, async () => Response.json({ data }));
      expect(result).toMatchObject({ ok: true, complete: false, models: [] });
    }
    for (const payload of [{ data: [], error: { message: 'rejected' } }, { data: [{ id: 'no-routes' }] }]) {
      expect(await fetchProviderModels(input, async () => Response.json(payload))).toMatchObject({ ok: false });
    }
    expect(await fetchProviderModels(input, async () => new Response(null, { status: 401 })))
      .toMatchObject({ ok: false, status: 401 });
  });
});

describe('GLM ordinary catalog with optional Flash discovery', () => {
  const baseUrl = 'https://open.bigmodel.cn/api/paas/v4';
  const flash = 'glm-realtime-flash';
  const ordinary = { id: 'glm-5', display_name: 'GLM-5' };
  const http = (rows: { id: string }[]) => async () => Response.json({ data: rows });
  const glm = (extra: Partial<ProviderModelsFetchSpec> = {}): ProviderModelsFetchSpec =>
    ({ baseUrl, agent: 'codex', wireProtocol: 'openai-chat', apiKey: 'fixture', authMethod: 'apiKey', ...extra });

  it.each([true, false])('merges Flash exactly once (already listed: %s)', async listed => {
    const probe = vi.fn(async () => 'available' as const);
    const result = await fetchProviderModels(glm({ probeGlmFlash: probe }), http(listed ? [ordinary, { id: flash }] : [ordinary]));
    expect(probe).toHaveBeenCalledTimes(listed ? 0 : 1);
    expect(result).toMatchObject({ ok: true, complete: true, models: [
      { id: ordinary.id, name: ordinary.display_name }, { id: flash, discoveredMetadata: { mode: 'realtime' } },
    ] });
    expect(result.models?.[1].discoverySnapshotId).toBeTruthy();
  });

  it.each(['unknown', 'unavailable', 'exception'] as const)('preserves ordinary results on %s', async status => {
    const probe = vi.fn(() => { if (status === 'exception') throw Error(); return Promise.resolve(status); });
    const normal = await fetchProviderModels(glm(), http([ordinary]));
    const actual = await fetchProviderModels(glm({ probeGlmFlash: probe }), http([ordinary]));
    expect(actual).toEqual({ ...normal, glmFlashProbe: status === 'exception' ? 'unknown' : status });
    expect(probe).toHaveBeenCalledOnce();
  });

  it.each(['https://open.bigmodel.cn/api/anthropic', 'https://open.bigmodel.cn/api/coding/paas/v4', baseUrl])(
    'confirms ordinary preset Flash separately from the chat catalog at %s', async chatBase => {
      const probe = vi.fn(async () => 'available' as const);
      const spec = glm({ baseUrl: chatBase, catalogPresetId: 'zhipu-glm-cn', probeGlmFlash: probe });
      const response = http([ordinary, { id: flash }]);
      const found = await fetchProviderModels(spec, response);
      expect(probe).toHaveBeenCalledOnce();
      expect(found.models?.map(model => model.id)).toEqual([ordinary.id, flash]);
      expect(found.models?.[1]).toMatchObject({ discoverySnapshotId: expect.any(String),
        discoveredMetadata: { mode: 'realtime', modalities: { input: ['audio', 'text'], output: ['audio', 'text'] } } });
      for (const access of ['unknown', 'unavailable'] as const) {
        const result = await fetchProviderModels({ ...spec, probeGlmFlash: async () => access }, response);
        expect(result).toMatchObject({ ok: true, complete: true, glmFlashProbe: access });
        expect(result.models?.map(model => model.id)).toEqual([ordinary.id]);
      }
      const denied = await fetchProviderModels({ ...spec, probeGlmFlash: async () => 'unavailable' },
        async () => new Response('', { status: 403 }));
      expect(denied).toMatchObject({ ok: false, status: 403, glmFlashProbe: 'unavailable' });
      const onlyVoice = await fetchProviderModels(spec, async () => new Response('', { status: 403 }));
      expect(onlyVoice).toMatchObject({ ok: true, complete: false, models: [{ id: flash }] });
    },
  );

  it('skips unrelated endpoints, alternate discovery URLs, OAuth, and failed catalogs', async () => {
    const probe = vi.fn(async () => 'available' as const);
    for (const extra of [{ baseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4' }, { baseUrl: 'https://proxy.example/v4' },
      { modelsUrl: baseUrl + '/alternate' }, { authMethod: 'oauth' as const }, { apiKey: null }]) {
      const result = await fetchProviderModels(glm({ ...extra, probeGlmFlash: probe }), http([ordinary]));
      expect(result.models?.map(m => m.id)).toEqual([ordinary.id]);
    }
    expect((await fetchProviderModels(glm({ probeGlmFlash: probe }), async () => new Response('', { status: 401 }))).ok).toBe(false);
    expect(probe).not.toHaveBeenCalled();
  });
});
