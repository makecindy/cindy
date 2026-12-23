import { describe, expect, it, vi } from 'vitest';
import {
  BYOK_MEDIA_PASSTHROUGH_CAPABILITY, buildUserProvider, BUNDLED_CATALOG,
  parseByokProvidersResponse, type ByokCredential,
} from '@cindy/model-providers';
import {
  byokMediaGuideScope, byokMediaModels, byokMediaRuntimeModels, isByokMediaModelPaused, resolveByokMediaConnection, setByokMediaRefresh,
  type ByokMediaSource,
} from '../byokMedia.js';
import { createByokCache } from '../byokCache.js';
import { buildByokProvider } from '../byokProvider.js';
import { buildByokPricing } from '../byokPricing.js';
import { createByokSync } from '../byokSync.js';
import {
  setByokCredentialReader, setByokEndpointReader, setByokPluginDirectoryReader, setReadyByokOrganizationReader,
} from '../byokCredentials.js';
import { customMediaGuideProtocol, mediaGuideScope, resolveCustomMediaConnection } from '../../cindy-brain/customMediaConnection.js';
import { videoConnectionRevision } from '../../cindy-media/customVideoProtocol.js';

const capabilities = [BYOK_MEDIA_PASSTHROUGH_CAPABILITY];
const media = { id: 'byok-team/clip', name: 'Video', mode: 'video_generation', agents: [], perAgent: {},
  nativeApi: 'tokenhub-minimax-video-v2', modalities: { input: ['text'], output: ['video'] },
  currency: 'CNY', inputCostPerToken: 0.00001, costDiscount: 0.2 };
const directory = { schemaVersion: 3, organizationId: 'team', capabilities, revision: 'r1', providers: [
  { id: 'byok-team', name: 'Team', connectionRevision: 1, models: [media] },
] };
const credential: Extract<ByokCredential, { status: 'ready' }> = {
  providerId: 'byok-team', connectionRevision: 1, status: 'ready', endpoint: 'https://gateway.example.invalid/v1', apiKey: 'fixture-only',
};

describe('BYOK media connections', () => {
  it('persists a media-only directory, negotiates on Desktop and reloads the same revision', async () => {
    let data: string | null = null;
    const cache = createByokCache({ read: () => data, write: (_, value) => { data = value; return true; } });
    const owner = { scope: 'local', cacheScope: 'user-cn', organizationId: 'team' };
    const fetch = vi.fn().mockResolvedValueOnce(directory).mockResolvedValueOnce({ schemaVersion: 1, organizationId: 'team', credentials: [credential] });
    const sync = createByokSync({ cache, capabilities, fetch, replace: vi.fn() });
    sync.setOwner(owner);
    await sync.sync();
    expect(fetch.mock.calls[0]![1].headers['X-Cindy-Model-Capabilities']).toEqual('byok_media_passthrough');
    const cached = cache.load(owner)!;
    expect(cached.connections[0]?.provider.mediaModels?.[0]?.id).toBe(media.id);
    expect(cache.load({ ...owner, cacheScope: 'other' })).toBeNull();
    const replace = vi.fn();
    const next = createByokSync({ cache, capabilities, fetch, replace });
    next.setOwner(owner);
    expect(replace.mock.lastCall?.[1]).toEqual(cached.connections);
    fetch.mockResolvedValueOnce(directory).mockResolvedValueOnce({ schemaVersion: 1, organizationId: 'team', credentials: [credential] });
    await next.sync();
    expect(next.getStatus().providers).toEqual([{ providerId: credential.providerId, state: 'ready' }]);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(buildByokPricing(cached.catalog.providers)['byok-team']?.[media.id]).toMatchObject({ inputPerMtok: 10, outputPerMtok: 10, currency: 'CNY', costDiscount: 0.2 });
  });

  it('hides a paused model from new tasks after a refresh and after a restart, while its tasks stay queryable', async () => {
    const pausedDirectory = { ...directory, providers: [{ ...directory.providers[0]!, models: [{ ...media, paused: true }] }] };
    let data: string | null = null;
    const cache = createByokCache({ read: () => data, write: (_, value) => { data = value; return true; } });
    const owner = { scope: 'local', cacheScope: 'user-cn', organizationId: 'team' };
    const fetch = vi.fn().mockResolvedValueOnce(pausedDirectory).mockResolvedValueOnce({ schemaVersion: 1, organizationId: 'team', credentials: [credential] });
    const refreshed = vi.fn();
    const sync = createByokSync({ cache, capabilities, fetch, replace: refreshed });
    sync.setOwner(owner);
    await sync.sync();
    const restarted = vi.fn();
    createByokSync({ cache, capabilities, fetch, replace: restarted }).setOwner(owner);
    const sources = [refreshed.mock.lastCall?.[1], restarted.mock.lastCall?.[1]] as { provider: Parameters<typeof buildByokProvider>[0]['provider'] }[][];
    setByokCredentialReader((id, agent) => id === credential.providerId && agent === 'media' ? credential.apiKey : null);
    setByokEndpointReader(() => credential.endpoint);
    setReadyByokOrganizationReader(() => 'team');
    for (const connections of sources) {
      const provider = connections[0]!.provider;
      expect(provider.mediaModels).toEqual([expect.objectContaining({ id: media.id, paused: true })]);
      setByokPluginDirectoryReader(() => ({ organizationId: 'team', revision: 'r1', providers: [provider], live: true, authoritative: true }));
      const built = buildByokProvider({ provider, credential });
      expect(byokMediaModels(built)).toEqual([]);
      expect(byokMediaRuntimeModels(provider.id, provider.mediaModels!)).toEqual([]);
      expect(isByokMediaModelPaused(built.byokMediaModels, media.id)).toBe(true);
      expect(resolveByokMediaConnection(provider.id, media.id, 'video.generate', 'pi', () => 'member-cn')?.baseUrl)
        .toBe('https://gateway.example.invalid');
    }
  });

  it('keeps managed media out of chat and image adapters, refreshes on 401 once and fences account changes', async () => {
    const parsed = parseByokProvidersResponse(directory, capabilities);
    if (!parsed.ok) throw new Error(parsed.error);
    const provider = parsed.value.providers[0]!;
    const built = buildByokProvider({ provider, credential });
    expect(built.agents).toEqual([]);
    expect(built.models).toEqual({});
    expect(built.imageModels).toBeUndefined();
    expect(built.videoModels).toBeUndefined();
    const target = { providerId: provider.id, agent: 'pi' as const, modelId: media.id };
    expect(mediaGuideScope(built, target)).toBeTruthy();
    let key = credential.apiKey;
    let organization = 'team';
    let scope: string | null = 'member-cn';
    setByokCredentialReader((id, agent) => id === provider.id && agent === 'media' ? key : null);
    setByokEndpointReader(() => credential.endpoint);
    setByokPluginDirectoryReader(() => ({ ...parsed.value, live: true, authoritative: true }));
    setReadyByokOrganizationReader(() => organization);
    const refresh = vi.fn(async () => { key = 'rotated-fixture'; return true; });
    setByokMediaRefresh(refresh);
    expect(byokMediaModels(built)).toMatchObject([{ sourceAgents: ['pi'], guideProtocol: media.nativeApi }]);
    const read = () => resolveByokMediaConnection(provider.id, media.id, 'video.generate', 'pi', () => scope);
    const connection = read()!;
    expect(connection.baseUrl).toBe('https://gateway.example.invalid');
    expect(await connection.onAuthRejected?.({ status: 403, body: '' })).toBe(false);
    expect(refresh).not.toHaveBeenCalled();
    expect(await connection.onAuthRejected?.({ status: 401, body: '' })).toBe(true);
    expect(connection.headers.Authorization).toBe('Bearer rotated-fixture');
    expect(read()?.revision).toBe(connection.revision);
    expect(await read()?.onAuthRejected?.({ status: 401, body: '' })).toBe(false);
    expect(refresh).toHaveBeenCalledTimes(1);
    organization = 'other';
    expect(read()).toBeNull();
    organization = 'team';
    scope = 'member-sg';
    expect(read()?.revision).not.toBe(connection.revision);
    expect(connection.assertCurrent).toThrow('CONNECTION_CHANGED');
    scope = null;
    expect(read()).toBeNull();
  });

  it('serves the Host from an injected source with the same models, scope, revision and 401 rules', async () => {
    const parsed = parseByokProvidersResponse(directory, capabilities);
    if (!parsed.ok) throw new Error(parsed.error);
    const provider = parsed.value.providers[0]!;
    const built = buildByokProvider({ provider, credential });
    setByokCredentialReader(() => null);
    setReadyByokOrganizationReader(() => null);
    expect(byokMediaModels(built)).toEqual([]);
    expect(byokMediaRuntimeModels(provider.id, provider.mediaModels!)).toMatchObject([{ id: media.id, providerId: provider.id,
      sourceAgents: ['pi'], guideProtocol: media.nativeApi, guideDriven: true }]);
    const target = { providerId: provider.id, agent: 'pi' as const, modelId: media.id };
    expect(byokMediaGuideScope(provider.id, media.id)).toBe(mediaGuideScope(built, target));
    let key = 'host-fixture';
    let organization: string | null = 'team';
    const refresh = vi.fn(async () => { key = 'host-rotated-fixture'; });
    const source: ByokMediaSource = {
      directory: () => ({ organizationId: 'team', providers: [provider] }),
      readyOrganization: () => organization,
      inferenceBase: () => 'https://host-gateway.example.invalid',
      mediaKey: () => key,
      refresh,
    };
    const read = (capability: 'video.generate' | 'audio.generate' = 'video.generate') =>
      resolveByokMediaConnection(provider.id, media.id, capability, 'pi', () => 'host-scope', source);
    expect(resolveByokMediaConnection(provider.id, media.id, 'video.generate', 'pi', () => 'host-scope')).toBeNull();
    expect(read('audio.generate')).toBeNull();
    const connection = read()!;
    expect(connection.baseUrl).toBe('https://host-gateway.example.invalid');
    expect(connection.headers.Authorization).toBe('Bearer host-fixture');
    expect(await connection.onAuthRejected?.({ status: 403, body: '' })).toBe(false);
    expect(await connection.onAuthRejected?.({ status: 401, body: '' })).toBe(true);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(connection.headers.Authorization).toBe('Bearer host-rotated-fixture');
    organization = null;
    expect(connection.assertCurrent).toThrow('CONNECTION_CHANGED');
  });
});

it('routes personal images, videos and speech to the preset origin, with revisions stable across key rotation', () => {
  const presets = BUNDLED_CATALOG.presets!;
  const preset = presets.find(item => item.id === 'tencent-tokenhub')!;
  const pi = preset.runtimes.pi!;
  const provider = buildUserProvider({ id: 'personal', name: preset.name,
    runtimes: { pi: { ...pi, catalogPresetId: preset.id } } }, { presets });
  let key = 'personal-fixture';
  for (const model of pi.media!.models) {
    const options = { getProvider: () => provider, readApiKey: () => key, isOwnerBoundaryPending: () => false };
    const get = () => resolveCustomMediaConnection(options, model.id, model.mode === 'image_generation' ? 'image' :
      model.mode === 'video_generation' ? 'video' : 'audio', { agent: 'pi', guideDriven: true })!;
    expect(customMediaGuideProtocol(provider, model.id, 'pi')).toBe('tencent-tokenhub');
    expect(mediaGuideScope(provider, { agent: 'pi', modelId: model.id, providerId: provider.id })).toBeTruthy();
    const connection = get();
    expect(connection.baseUrl).toBe('https://tokenhub.tencentmaas.com');
    expect(connection.headers.authorization).toBe('Bearer ' + key);
    const revision = videoConnectionRevision(provider.id, model.id, connection);
    key += 'x';
    expect(get().headers.authorization).toBe('Bearer ' + key);
    expect(videoConnectionRevision(provider.id, model.id, get())).toBe(revision);
    expect(videoConnectionRevision(provider.id, model.id, { ...get(), baseUrl: 'https://tokenhub.tencentmaas.cn' })).not.toBe(revision);
  }
});
