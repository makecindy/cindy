
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createAccountCodexImageChannel,
  createCodexImageAuthAcquirer,
  getCodexImageAuthBinding,
  hasPoolCodexImageAuth,
  runPoolCodexImage,
  setCodexImageAuthBinding,
} from '../codexImageAuthBinding.js';

afterEach(() => setCodexImageAuthBinding(null));

describe('codexImageAuthBinding', () => {
  it('fail closed before assembly and returns the statically injected callbacks', async () => {
    expect(() => getCodexImageAuthBinding()).toThrow('not configured');

    const getAuth = vi.fn(async () => ({ accessToken: 'fake-token', accountId: 'fake-account' }));
    const onAuthFailure = vi.fn(async () => true);
    setCodexImageAuthBinding({ getAuth, onAuthFailure });

    await expect(getCodexImageAuthBinding().getAuth()).resolves.toEqual({
      accessToken: 'fake-token',
      accountId: 'fake-account',
    });
    expect(getAuth).toHaveBeenCalledOnce();
    await getCodexImageAuthBinding().onAuthFailure({
      status: 401,
      body: 'token_invalidated',
      failedAccessToken: 'fake-token',
    });
    expect(onAuthFailure).toHaveBeenCalledOnce();
  });

  it('checks the selected pool and dispatches with its leased account', async () => {
    const providerId = 'openai-sub-12345678';
    const model = `${providerId}/gpt-image-2`;
    const provider = {
      ...BUNDLED_CATALOG.providers.find(candidate => candidate.id === 'openai')!,
      id: providerId, subscriptionPool: 'openai' as const,
    };
    const readLegacyAuth = vi.fn();
    let readyProvider = 'openai';
    const hasPoolImageAuth = vi.fn(id => id === readyProvider);
    const auth = {
      getAuth: vi.fn(async () => ({ accessToken: 'fake-pool-token', accountId: 'fake-pool-account' })),
      assertDispatchable: vi.fn(),
      onAuthFailure: vi.fn(),
      release: vi.fn(),
    };
    const acquireAuth = vi.fn(async () => auth);
    const fetchImplementation = vi.fn(async (
      _url: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1], guard?: () => void,
    ) => {
      guard?.();
      return Response.json({ data: [{ b64_json: 'fixture' }] });
    });
    setCodexImageAuthBinding({ hasPoolImageAuth, acquireAuth, getAuth: readLegacyAuth, onAuthFailure: vi.fn() });
    const channel = createAccountCodexImageChannel(providerId, () => provider, { fetchImplementation });

    expect(channel.ready()).toBe(false);
    expect(hasPoolImageAuth).toHaveBeenCalledWith(providerId);
    readyProvider = providerId;
    expect(channel.ready()).toBe(true);
    await expect(channel.generateImage({ model, prompt: 'fixture' })).resolves.toEqual({
      data: [{ b64_json: 'fixture' }],
    });
    expect(acquireAuth).toHaveBeenCalledExactlyOnceWith(providerId, model, false);
    expect(fetchImplementation).toHaveBeenCalledWith(expect.stringContaining('/codex/images/generations'),
      expect.objectContaining({ headers: expect.objectContaining({
        Authorization: 'Bearer fake-pool-token', 'ChatGPT-Account-Id': 'fake-pool-account',
      }) }), expect.any(Function));
    expect(readLegacyAuth).not.toHaveBeenCalled();
    expect(auth.release).toHaveBeenCalledOnce();

    auth.assertDispatchable.mockImplementation(() => { throw new Error('Account moved'); });
    await expect(channel.generateImage({ model, prompt: 'fixture' })).rejects.toThrow('Account moved');
    expect(fetchImplementation).toHaveBeenCalledOnce();
    expect(auth.release).toHaveBeenCalledTimes(2);
  });

  it('allows local pool images for created providers and the built-in OpenAI pool only', async () => {
    const refs: Record<string, { kind: 'openai'; providerId: string; created?: true; apiKey?: true }> = {
      openai: { kind: 'openai', providerId: 'openai' },
      'openai-sub-12345678': { kind: 'openai', providerId: 'openai-sub-12345678', created: true },
      'openai-legacy': { kind: 'openai', providerId: 'openai-legacy' },
      'openai-api-key': { kind: 'openai', providerId: 'openai-api-key', apiKey: true },
    };
    const lease = {
      account: { id: 'fixture-account' },
      assertDispatchable: vi.fn(),
      observeFailure: vi.fn(),
      release: vi.fn(),
    };
    const acquireSubscriptionAccount = vi.fn(async () => lease);
    const getChatgptBridgeAuthForDispatch = vi.fn(async () => ({
      accessToken: 'fake-pool-token', accountId: 'fake-pool-account', canDispatch: () => true,
    }));
    const acquire = createCodexImageAuthAcquirer({
      resolveSubscriptionPoolProvider: ((id: string) => refs[id] ?? null) as never,
      acquireSubscriptionAccount: acquireSubscriptionAccount as never,
      getChatgptBridgeAuthForDispatch: getChatgptBridgeAuthForDispatch as never,
      invalidateChatgptBridgeAuth: vi.fn() as never,
    });

    const builtin = await acquire('openai', 'openai/gpt-image-2', false);
    await expect(builtin.getAuth()).resolves.toMatchObject({ accessToken: 'fake-pool-token' });
    expect(getChatgptBridgeAuthForDispatch).toHaveBeenLastCalledWith('openai', lease.account);
    expect(lease.assertDispatchable).toHaveBeenCalled();
    builtin.release();
    await expect(acquire('openai', 'openai/gpt-image-2', true)).resolves.toBeDefined();
    await expect(acquire('openai-sub-12345678', 'openai-sub-12345678/gpt-image-2', false)).resolves.toBeDefined();
    await expect(acquire('openai-sub-12345678', 'openai-sub-12345678/gpt-image-2', true))
      .rejects.toThrow('OpenAI image account is unavailable');
    await expect(acquire('openai', 'openai/other-image-model', false))
      .rejects.toThrow('OpenAI image account is unavailable');
    await expect(acquire('openai-legacy', 'openai-legacy/gpt-image-2', false))
      .rejects.toThrow('OpenAI image account is unavailable');
    await expect(acquire('openai-api-key', 'openai-api-key/gpt-image-2', false))
      .rejects.toThrow('OpenAI image account is unavailable');

    acquireSubscriptionAccount.mockResolvedValueOnce(null as never);
    await expect(acquire('openai', 'openai/gpt-image-2', false))
      .rejects.toThrow('OpenAI image account is unavailable');
  });

  it('runs a built-in pool image request with a leased account and re-checks the source', async () => {
    const auth = {
      getAuth: vi.fn(async () => ({ accessToken: 'fake-pool-token', accountId: 'fake-pool-account' })),
      assertDispatchable: vi.fn(),
      onAuthFailure: vi.fn(),
      release: vi.fn(),
    };
    const acquireAuth = vi.fn(async () => auth);
    setCodexImageAuthBinding({
      hasPoolImageAuth: id => id === 'openai', acquireAuth, getAuth: vi.fn(), onAuthFailure: vi.fn(),
    });
    expect(hasPoolCodexImageAuth('openai')).toBe(true);
    expect(hasPoolCodexImageAuth('openai-sub-12345678')).toBe(false);

    const fetchImplementation = vi.fn(async (
      _url: Parameters<typeof fetch>[0], _init?: Parameters<typeof fetch>[1], guard?: () => void,
    ) => {
      guard?.();
      return Response.json({ data: [{ b64_json: 'fixture' }] });
    });
    let sourceCurrent = true;
    const assertSource = () => { if (!sourceCurrent) throw new Error('OpenAI image source changed before dispatch'); };
    const params = { model: 'openai/gpt-image-2', prompt: 'fixture' };
    await expect(runPoolCodexImage('openai', params.model, { fetchImplementation }, assertSource,
      channel => channel.generateImage(params))).resolves.toEqual({ data: [{ b64_json: 'fixture' }] });
    expect(acquireAuth).toHaveBeenCalledExactlyOnceWith('openai', 'openai/gpt-image-2', false);
    expect(fetchImplementation).toHaveBeenCalledWith(expect.stringContaining('/codex/images/generations'),
      expect.objectContaining({ headers: expect.objectContaining({
        Authorization: 'Bearer fake-pool-token', 'ChatGPT-Account-Id': 'fake-pool-account',
      }) }), expect.any(Function));
    expect(auth.release).toHaveBeenCalledOnce();

    sourceCurrent = false;
    await expect(runPoolCodexImage('openai', params.model, { fetchImplementation }, assertSource,
      channel => channel.generateImage(params))).rejects.toThrow('OpenAI image source changed before dispatch');
    expect(fetchImplementation).toHaveBeenCalledOnce();
    expect(auth.release).toHaveBeenCalledTimes(2);

    await expect(runPoolCodexImage('openai', 'openai/other-model', { fetchImplementation }, assertSource,
      channel => channel.generateImage({ ...params, model: 'openai/other-model' })))
      .rejects.toThrow('OpenAI image source or model is unavailable');
    expect(acquireAuth).toHaveBeenCalledTimes(2);
  });
});
