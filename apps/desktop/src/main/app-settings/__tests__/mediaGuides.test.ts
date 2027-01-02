import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildUserProvider, runtimeCustomProviderId, type CustomProviderConfig } from '@cindy/model-providers';
const state = vi.hoisted(() => ({ root: '', generation: 1 }));
const fetch = vi.hoisted(() => vi.fn());
vi.mock('../preferences.js', () => ({ manageAppPreferences: vi.fn() }));
vi.mock('../../ownerContext.js', () => ({ configureOwnerContext: () => {}, activeDataOwnerId: () => 'owner', isOwnerBoundaryPending: () => false,
  ownerScopedPath: (name: string) => path.join(state.root, name) }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://metadata.example' }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: fetch,
  ServerApiError: class extends Error { constructor(readonly code: string, readonly statusCode: number, message: string) { super(message); } } }));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({}) }));
vi.mock('../../cindy-brain/mediaDisplayVisibility.js', () => ({ isCatalogMediaModelVisible: () => true }));
import { ServerApiError } from '../../serverApiClient.desktop.js';
import { configureProviderMediaRuntime } from '../../cindy-media/providerMediaRuntime.js';
import { getMediaGuide } from '../../model-access/mediaModels.js';
import { configureModelSettingsActions, manageAppModels } from '../models.js';

const target = { providerId: 'relay', agent: 'pi' as const, modelId: 'new-image' };
const guide = { schemaVersion: 1, guideId: 'user-media', revision: 'draft', operations: [{
  capability: 'image.generate', request: { method: 'POST', path: '/render', timeoutMs: 1000, maxRequestBytes: 1024, maxResponseBytes: 1024 },
  response: { mode: 'sync', media: [{ path: ['image'], encoding: 'base64', kind: 'image' }] },
  instructions: 'Send prompt.', inputSchema: { type: 'object' }, exampleBody: { prompt: 'cat' },
}] };
const request = { operation: 'mediaGuide' as const, target };
const revisionOf = (result: { customRevision?: unknown }): string => {
  if (typeof result.customRevision !== 'string') throw new Error('missing custom revision');
  return result.customRevision;
};

describe('media Guide settings operations', () => {
  it.each(['openai', 'gemini', 'xai', 'codex-account'])('saves a native %s Guide without a chat model declaration', async (providerId) => {
    const nativeTarget = { ...target, providerId, agent: 'codex' as const };
    configureProviderMediaRuntime({ listModels: () => [], guideScope: () => 'native-1', guideTarget: candidate => ({ ...candidate, agent: 'pi' }),
      invoke: async () => { throw new Error('must not generate'); } });
    configureModelSettingsActions({ owner: () => ({ dataOwnerId: 'owner', ownerGeneration: state.generation }),
      list: async () => ({ providers: [{ id: providerId, source: 'builtin', auth: { method: 'oauth' }, models: {},
        imageModels: [{ id: target.modelId, modalities: { input: ['text'], output: ['image'] } }] }] }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
    const saved = await manageAppModels({ ...request, target: nativeTarget, change: { action: 'save', guide, expectedRevision: null } }, async () => {});
    expect(saved).toMatchObject({ saved: true, source: 'custom' });
    expect(await manageAppModels({ ...request, target: { ...nativeTarget, agent: 'pi' }, change: { action: 'get' } }, async () => {}))
      .toMatchObject({ source: 'custom', guide: { revision: saved.customRevision } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps Cindy AI official-only without suggesting connection configuration', async () => {
    expect(await manageAppModels({ ...request, target: { ...target, providerId: 'xd' }, change: { action: 'save', guide, expectedRevision: null } }, async () => {}))
      .toMatchObject({ ok: false, errorCode: 'GUIDE_OVERRIDE_NOT_SUPPORTED' });
    expect(await manageAppModels({ ...request, target: { ...target, providerId: 'xd' }, change: { action: 'clear', expectedRevision: 'revision-1' } }, async () => {}))
      .toMatchObject({ ok: false, errorCode: 'GUIDE_OVERRIDE_NOT_SUPPORTED' });
    expect(fs.readdirSync(state.root)).toEqual([]);
  });
  describe('enterprise official Guide query', () => {
    const getOfficial = { ...request, change: { action: 'get' as const } };
    const guidePath = '/api/model-access/invocation-guide?modelId=new-image&protocol=tencent-tokenhub';

    beforeEach(() => {
      configureProviderMediaRuntime({ listModels: () => [], guideScope: () => 'enterprise-1', guideOfficialOnly: () => true,
        guideProtocol: () => 'tencent-tokenhub', invoke: async () => { throw new Error('must not generate'); } });
    });

    it('returns a structured error without exposing upstream diagnostics', async () => {
      const diagnostic = 'upstream 503 diagnostic';
      fetch.mockRejectedValueOnce(new ServerApiError('UPSTREAM_UNAVAILABLE', 503, diagnostic));

      const result = await manageAppModels(getOfficial, async () => {});

      expect(result).toMatchObject({ ok: false, errorCode: 'GUIDE_ACCESS_FAILED' });
      expect(JSON.stringify(result)).not.toContain(diagnostic);
      expect(fetch).toHaveBeenCalledExactlyOnceWith(guidePath, expect.any(Object));
    });

    it('returns a structured error for an unsupported Guide schema', async () => {
      fetch.mockResolvedValueOnce({ modelId: target.modelId, guide: { ...guide, schemaVersion: 999 } });

      await expect(manageAppModels(getOfficial, async () => {}))
        .resolves.toMatchObject({ ok: false, errorCode: 'GUIDE_ACCESS_FAILED' });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(guidePath, expect.any(Object));
    });

    it('returns a compatible official Guide', async () => {
      fetch.mockResolvedValueOnce({ modelId: target.modelId, guide });

      await expect(manageAppModels(getOfficial, async () => {}))
        .resolves.toMatchObject({ status: 'available', source: 'official', customRevision: null, guide });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(guidePath, expect.any(Object));
    });

    it('keeps a confirmed missing Guide distinct from a lookup failure', async () => {
      await expect(manageAppModels(getOfficial, async () => {}))
        .resolves.toMatchObject({ status: 'missing', customRevision: null, errorCode: 'GUIDE_NOT_AVAILABLE' });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(guidePath, expect.any(Object));
    });

    it('rejects overrides without fetching or storing a Guide', async () => {
      for (const change of [{ action: 'validate' as const, guide },
        { action: 'save' as const, guide, expectedRevision: null },
        { action: 'clear' as const, expectedRevision: 'revision-1' }]) {
        expect(await manageAppModels({ ...request, change }, async () => {}))
          .toMatchObject({ ok: false, errorCode: 'GUIDE_OVERRIDE_NOT_SUPPORTED' });
      }
      expect(fetch).not.toHaveBeenCalled();
      expect(fs.readdirSync(state.root)).toEqual([]);
    });

    it.each(['available', 'failed'])('rejects a %s query receipt after the owner changes', async outcome => {
      let ownerGeneration = 1;
      configureModelSettingsActions({ owner: () => ({ dataOwnerId: 'owner', ownerGeneration })
      } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
      fetch.mockImplementationOnce(async () => {
        ownerGeneration++;
        if (outcome === 'failed') throw new ServerApiError('UPSTREAM_UNAVAILABLE', 503, 'unavailable');
        return { modelId: target.modelId, guide };
      });

      await expect(manageAppModels(getOfficial, async () => {})).rejects.toThrow('OWNER_SCOPE_CHANGED');
      expect(fetch).toHaveBeenCalledExactlyOnceWith(guidePath, expect.any(Object));
    });
  });
  it('allows reading the official Cindy AI Guide without creating an override', async () => {
    fetch.mockResolvedValueOnce({ modelId: target.modelId, guide });
    expect(await manageAppModels({ ...request, target: { ...target, providerId: 'xd' }, change: { action: 'get' } }, async () => {}))
      .toMatchObject({ source: 'official', status: 'available', customRevision: null });
    expect(fs.readdirSync(state.root)).toEqual([]);
  });
  beforeEach(() => {
    state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-guide-settings-'));
    fetch.mockReset().mockRejectedValue(new ServerApiError('MEDIA_INVOCATION_GUIDE_NOT_FOUND', 404, 'missing'));
    configureProviderMediaRuntime({ listModels: () => [], guideScope: candidate => candidate.providerId === 'relay' && candidate.agent === 'pi' ? 'route-1' : null,
      invoke: async () => { throw new Error('must not generate'); } });
    configureModelSettingsActions({ owner: () => ({ dataOwnerId: 'owner', ownerGeneration: state.generation }),
      list: async () => ({ providers: [{ id: 'relay', models: { pi: [{ id: 'new-image', mode: 'image_generation', modalities: { input: ['text'], output: ['image'] } }] } }] }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
  });
  afterEach(() => fs.rmSync(state.root, { force: true, recursive: true }));
  it('persists thirteen image declarations through the supported connection entry and keeps duplicate owners', async () => {
    const baseUrl = 'https://relay.example/v1';
    let config: CustomProviderConfig = { id: 'issue-relay', name: 'Issue relay', auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl, wireProtocol: 'openai-chat', models: [] }, codex: { baseUrl, wireProtocol: 'openai-chat', models: [] } } };
    const providerId = runtimeCustomProviderId(config.id);
    configureModelSettingsActions({ owner: () => ({ dataOwnerId: 'owner', ownerGeneration: state.generation }),
      connections: { get: async () => config, checkHostChange: () => null,
        update: async (_old: CustomProviderConfig, _keys: unknown, guard: () => Promise<void>, mutate: (current: CustomProviderConfig) => CustomProviderConfig) => {
          await guard(); config = mutate(config); return { ok: true };
        } },
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
    const models = Array.from({ length: 13 }, (_, i) => ({ id: `draw-${i}`, mode: 'image_generation' as const,
      modalities: { input: ['text' as const, 'image' as const], output: ['image' as const] } }));
    for (const agent of ['pi', 'codex'] as const) {
      expect(await manageAppModels({ operation: 'connection', change: { action: 'setRuntime', providerId, agent,
        runtime: { baseUrl, wireProtocol: 'openai-chat', imageApi: 'openai-images', models } } }, async () => {}))
        .toMatchObject({ saved: true });
    }
    expect(await manageAppModels({ operation: 'connection', change: { action: 'read', providerId } }, async () => {}))
      .toMatchObject({ runtimes: { pi: { imageApi: 'openai-images', models: expect.arrayContaining([expect.objectContaining(models[0]!)]) } } });
    const projected = buildUserProvider(config);
    expect(projected.imageModels).toHaveLength(13);
    expect(projected.imageModels?.every(model => model.sourceAgents?.includes('pi') && model.sourceAgents.includes('codex'))).toBe(true);
  });
  it('reads an existing public Guide without requesting a new protocol or rewriting paths', async () => {
    const published = { ...guide, operations: [{ ...guide.operations[0], request: { ...guide.operations[0]!.request,
      path: '/volcengine/api/v3/images/generations' } }] };
    fetch.mockResolvedValueOnce({ modelId: target.modelId, guide: published });
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, async () => {}))
      .toMatchObject({ source: 'official', guide: published });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/model-access/invocation-guide?modelId=new-image&protocol=gateway', expect.any(Object));
  });
  it('retains the existing explicit image protocol without probing a new HTTP projection', async () => {
    configureProviderMediaRuntime({ listModels: () => [], guideScope: () => 'route-1', guideProtocol: () => 'openai',
      invoke: async () => { throw new Error('must not generate'); } });
    fetch.mockResolvedValueOnce({ modelId: target.modelId, guide });
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, async () => {})).toMatchObject({ source: 'official', guide });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/model-access/invocation-guide?modelId=new-image&protocol=openai', expect.any(Object));
  });
  it('gets missing, validates and saves user evidence, then gets custom without a model call', async () => {
    const guard = vi.fn(async () => {});
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, guard)).toMatchObject({ status: 'missing', customRevision: null });
    expect(fs.readdirSync(state.root)).toEqual([]);
    expect(await manageAppModels({ ...request, change: { action: 'validate', guide } }, guard)).toMatchObject({ valid: true });
    const saved = await manageAppModels({ ...request, change: { action: 'save', guide, expectedRevision: null,
      evidence: { kind: 'prompt' } } }, guard);
    expect(saved).toMatchObject({ saved: true, verification: 'not_called' });
    fetch.mockClear();
    const result = await manageAppModels({ ...request, change: { action: 'get' } }, guard);
    expect(result).toMatchObject({ status: 'available', source: 'custom', guide: { revision: saved.customRevision } });
    expect(fetch).not.toHaveBeenCalled();
  });
  it('saves only the evidence kind when an internal caller includes a credential-bearing example', async () => {
    const secret = 'invalid-test-settings-evidence-key';
    const evidence = { kind: 'curl' as const,
      reference: `curl -H 'Authorization: Bearer ${secret}' https://example.test/render`,
      rawRequest: { headers: { Authorization: secret } } };
    const saved = await manageAppModels({ ...request, change: { action: 'save', guide, expectedRevision: null, evidence } }, async () => {});
    expect(saved).toMatchObject({ saved: true, verification: 'not_called' });
    const encoded = fs.readFileSync(path.join(state.root, 'media-guides.json'), 'utf8');
    expect(Object.values(JSON.parse(encoded).guides)).toEqual([expect.objectContaining({ evidence: { kind: 'curl' } })]);
    expect(encoded).not.toContain(secret);
    expect(encoded).not.toContain(evidence.reference);
    expect(fetch).not.toHaveBeenCalled();
  });
  it('rejects a stale write and preserves the latest Guide', async () => {
    const guard = async () => {};
    const saved = await manageAppModels({ ...request, change: { action: 'save', guide, expectedRevision: null } }, guard);
    expect(await manageAppModels({ ...request, change: { action: 'save', guide, expectedRevision: null } }, guard)).toMatchObject({ ok: false, errorCode: 'GUIDE_REVISION_CONFLICT' });
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, guard)).toMatchObject({ customRevision: saved.customRevision });
  });
  it('clears only the matching Guide and restores the default official image edit Guide', async () => {
    const officialGuide = { ...guide, guideId: 'official-gemini', revision: 'official-1', operations: [
      guide.operations[0],
      { ...guide.operations[0], capability: 'image.edit', request: { ...guide.operations[0]!.request, path: '/edit' },
        instructions: 'Edit the supplied image.', exampleBody: { prompt: 'edit', image: 'source' },
        inputSchema: { type: 'object', required: ['prompt', 'image'], properties: { prompt: { type: 'string' }, image: { type: 'string' } } } },
    ] };
    const otherTarget = { ...target, modelId: 'other-image' };
    configureProviderMediaRuntime({ listModels: () => [], guideScope: candidate => candidate.providerId === 'relay' && candidate.agent === 'pi' ? 'route-1' : null,
      invoke: async () => { throw new Error('must not generate'); } });
    configureModelSettingsActions({ owner: () => ({ dataOwnerId: 'owner', ownerGeneration: state.generation }),
      list: async () => ({ providers: [{ id: 'relay', models: { pi: [
        { id: target.modelId, mode: 'image_generation', modalities: { input: ['text', 'image'], output: ['image'] } },
        { id: otherTarget.modelId, mode: 'image_generation', modalities: { input: ['text'], output: ['image'] } },
      ] } }] }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
    const guard = vi.fn(async () => {});
    const saved = await manageAppModels({ ...request, change: { action: 'save', guide, expectedRevision: null } }, guard);
    const savedRevision = revisionOf(saved);
    const other = await manageAppModels({ ...request, target: otherTarget, change: { action: 'save', guide, expectedRevision: null } }, guard);
    expect(await getMediaGuide(target)).toMatchObject({ source: 'custom', value: { revision: savedRevision } });
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, guard))
      .toMatchObject({ source: 'custom', customRevision: savedRevision, guide: { revision: savedRevision } });
    fetch.mockResolvedValueOnce({ modelId: target.modelId, guide: officialGuide });
    expect(await manageAppModels({ ...request, change: { action: 'get', source: 'official' } }, guard))
      .toMatchObject({ source: 'official', customRevision: savedRevision,
        guide: { operations: expect.arrayContaining([expect.objectContaining({ capability: 'image.edit' })]) } });
    expect(await manageAppModels({ ...request, change: { action: 'clear', expectedRevision: 'stale-revision' } }, guard))
      .toMatchObject({ ok: false, errorCode: 'GUIDE_REVISION_CONFLICT' });
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, guard))
      .toMatchObject({ source: 'custom', customRevision: savedRevision });
    expect(await manageAppModels({ ...request, change: { action: 'clear', expectedRevision: savedRevision } }, guard))
      .toMatchObject({ cleared: true, customRevision: null });
    fetch.mockResolvedValueOnce({ modelId: target.modelId, guide: officialGuide });
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, guard))
      .toMatchObject({ source: 'official', status: 'available', customRevision: null,
        guide: { operations: expect.arrayContaining([expect.objectContaining({ capability: 'image.edit' })]) } });
    fetch.mockResolvedValueOnce({ modelId: target.modelId, guide: officialGuide });
    expect(await getMediaGuide(target)).toMatchObject({ source: 'official',
      value: { operations: expect.arrayContaining([expect.objectContaining({ capability: 'image.edit' })]) } });
    expect(await manageAppModels({ ...request, target: otherTarget, change: { action: 'get' } }, guard))
      .toMatchObject({ source: 'custom', customRevision: other.customRevision });
    expect(await manageAppModels({ ...request, change: { action: 'clear', expectedRevision: savedRevision } }, guard))
      .toMatchObject({ ok: false, errorCode: 'GUIDE_REVISION_CONFLICT' });
  });
  it('rejects clearing when the connection scope changed or authority was revoked', async () => {
    let scope = 'route-1';
    const configureRuntime = () => configureProviderMediaRuntime({ listModels: () => [], guideScope: candidate => candidate.providerId === 'relay' && candidate.agent === 'pi' ? scope : null,
      invoke: async () => { throw new Error('must not generate'); } });
    configureRuntime();
    const saved = await manageAppModels({ ...request, change: { action: 'save', guide, expectedRevision: null } }, async () => {});
    const savedRevision = revisionOf(saved);
    scope = 'route-2';
    expect(await manageAppModels({ ...request, change: { action: 'clear', expectedRevision: savedRevision } }, async () => {}))
      .toMatchObject({ ok: false, errorCode: 'GUIDE_REVISION_CONFLICT' });
    scope = 'route-1';
    let calls = 0;
    const guard = async () => { if (++calls === 3) throw new Error('revoked'); };
    expect(await manageAppModels({ ...request, change: { action: 'clear', expectedRevision: savedRevision } }, guard))
      .toMatchObject({ ok: false });
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, async () => {}))
      .toMatchObject({ source: 'custom', customRevision: savedRevision });
    calls = 0;
    const changedConnection = async () => { if (++calls === 3) { scope = 'route-2'; configureRuntime(); } };
    expect(await manageAppModels({ ...request, change: { action: 'clear', expectedRevision: savedRevision } }, changedConnection))
      .toMatchObject({ ok: false });
    scope = 'route-1';
    configureRuntime();
    expect(await manageAppModels({ ...request, change: { action: 'get' } }, async () => {}))
      .toMatchObject({ source: 'custom', customRevision: savedRevision });
  });
  it('keeps user-declared speech models out of media Guides while preset speech stays available', async () => {
    const speechGuide = { ...guide, operations: [{ ...guide.operations[0]!, capability: 'audio.generate',
      response: { mode: 'sync', media: [{ path: ['audio'], encoding: 'url', kind: 'audio', allowedUrlHosts: ['cdn.example'] }] } }] };
    configureModelSettingsActions({ owner: () => ({ dataOwnerId: 'owner', ownerGeneration: state.generation }),
      list: async () => ({ providers: [{ id: 'relay', models: { pi: [
        { id: 'voice', mode: 'audio_speech', modalities: { input: ['text'], output: ['audio'] } },
        { id: 'preset-voice', mode: 'audio_speech', presetMedia: true, modalities: { input: ['text'], output: ['audio'] } },
      ] } }] }),
    } as unknown as Parameters<typeof configureModelSettingsActions>[0]);
    for (const change of [{ action: 'get' as const }, { action: 'validate' as const, guide: speechGuide },
      { action: 'save' as const, guide: speechGuide, expectedRevision: null },
      { action: 'clear' as const, expectedRevision: 'revision-1' }]) {
      expect(await manageAppModels({ ...request, target: { ...target, modelId: 'voice' }, change }, async () => {}))
        .toMatchObject({ ok: false, errorCode: 'AUDIO_GUIDE_UNSUPPORTED' });
    }
    expect(fs.readdirSync(state.root)).toEqual([]);
    expect(await manageAppModels({ ...request, target: { ...target, modelId: 'preset-voice' }, change: { action: 'validate', guide: speechGuide } }, async () => {}))
      .toMatchObject({ valid: true, capabilities: ['audio.generate'] });
  });
  it('does not persist after authority revocation or for another runtime', async () => {
    let calls = 0;
    const guard = async () => { if (++calls === 3) throw new Error('revoked'); };
    expect(await manageAppModels({ ...request, change: { action: 'save', guide, expectedRevision: null } }, guard)).toMatchObject({ ok: false });
    expect(fs.readdirSync(state.root)).toEqual([]);
    expect(await manageAppModels({ ...request, target: { ...target, agent: 'codex' }, change: { action: 'get' } }, async () => {}))
      .toMatchObject({ ok: false, errorCode: 'MEDIA_DECLARATION_REQUIRED' });
    expect(fetch).not.toHaveBeenCalled();
  });
});
