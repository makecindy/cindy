import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServerApiClient, ServerApiError } from '../../serverApiClient.js';

const state = vi.hoisted(() => ({
  root: '',
  ownerScope: 'owner-a',
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../provider-group/managementScope.js', () => ({
  captureProviderManagementScope: () => {
    const captured = state.ownerScope;
    return () => {
      if (state.ownerScope !== captured) throw new Error('account changed');
    };
  },
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => state.ownerScope,
  ownerScopedUserDataPath: (...parts: string[]) => path.join(state.root, ...parts),
}));

import {
  createAvailabilityPolicy,
  isShareAvailabilityNotFoundError,
} from '../providerShareAvailabilityPolicyCore.js';

function registryFile(): string {
  return path.join(state.root, 'provider-share-availability.json');
}

function readRegistry(): { shares: Record<string, string> } {
  return JSON.parse(fs.readFileSync(registryFile(), 'utf8')) as { shares: Record<string, string> };
}

describe('providerShareAvailabilityPolicyCore', () => {
  beforeEach(() => {
    state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-availability-policy-core-'));
    state.ownerScope = 'owner-a';
  });

  afterEach(() => {
    fs.rmSync(state.root, { recursive: true, force: true });
  });

  it('routes native pool revocations exclusively to the original transport across restarts', async () => {
    const disableLegacy = vi.fn(), disableAgentNetPool = vi.fn(), save = vi.fn();
    const writer = createAvailabilityPolicy(disableLegacy, { disableAgentNetPool });
    await writer.rememberAvailabilityShare('down', 'group', 'agent-net');
    const unsupported = createAvailabilityPolicy(disableLegacy);
    expect(unsupported.hasAgentNetPoolRegistration('down')).toBe(true);
    await expect(unsupported.withAvailabilityPolicyMutation('group', save)).rejects.toThrow('Native pool revocation is unavailable');
    expect(save).not.toHaveBeenCalled();
    const active = createAvailabilityPolicy(disableLegacy, { disableAgentNetPool });
    await active.withAvailabilityPolicyMutation('group', save);
    expect(disableLegacy).not.toHaveBeenCalled();
    expect(disableAgentNetPool).toHaveBeenCalledWith('down');
    expect(disableAgentNetPool.mock.invocationCallOrder[0]).toBeLessThan(save.mock.invocationCallOrder[0]);
    expect(active.hasAgentNetPoolRegistration('down')).toBe(false);
  });

  it('identifies only confirmed HTTP 404 NOT_FOUND server errors', () => {
    expect(isShareAvailabilityNotFoundError(new ServerApiError('NOT_FOUND', 404, 'absent'))).toBe(true);
    expect(isShareAvailabilityNotFoundError({ code: 'NOT_FOUND', status: 404 })).toBe(true);
    expect(isShareAvailabilityNotFoundError(new ServerApiError('HTTP_404', 404, 'gateway 404'))).toBe(false);
    expect(isShareAvailabilityNotFoundError(new ServerApiError('NOT_FOUND', 500, 'wrong status'))).toBe(false);
    expect(isShareAvailabilityNotFoundError(new ServerApiError('INTERNAL_ERROR', 500, 'server'))).toBe(false);
    expect(isShareAvailabilityNotFoundError({ code: 'NOT_FOUND' })).toBe(false);
    expect(isShareAvailabilityNotFoundError(new Error('network'))).toBe(false);
    expect(isShareAvailabilityNotFoundError(null)).toBe(false);
  });

  it('prunes stale share registrations on confirmed 404 NOT_FOUND and completes the mutation', async () => {
    const calls: string[] = [];
    const policy = createAvailabilityPolicy(async (shareId) => {
      calls.push(shareId);
      if (shareId === 'stale-openai-share') {
        throw new ServerApiError('NOT_FOUND', 404, '请求失败 (404)');
      }
    });

    await policy.rememberAvailabilityShare('stale-openai-share', 'openai');
    await policy.rememberAvailabilityShare('active-openai-share', 'openai');
    await policy.rememberAvailabilityShare('other-xai-share', 'xai');

    const work = vi.fn(async () => 'saved');
    await expect(policy.withAvailabilityPolicyMutation('openai', work)).resolves.toBe('saved');

    expect(calls).toEqual(['stale-openai-share', 'active-openai-share']);
    expect(work).toHaveBeenCalledTimes(1);
    expect(readRegistry()).toEqual({
      shares: {
        'other-xai-share': 'xai',
      },
    });
  });

  it.each([
    ['proxy HTTP_404 without NOT_FOUND code', new ServerApiError('HTTP_404', 404, 'gateway 404')],
    ['500 server error', new ServerApiError('INTERNAL_ERROR', 500, 'boom')],
    ['network failure', new ServerApiError('NETWORK_ERROR', 0, 'offline')],
    ['non-HTTP NOT_FOUND object', Object.assign(new Error('local not found'), { code: 'NOT_FOUND' })],
  ])('fails closed and preserves registrations on %s', async (_label, failure) => {
    const policy = createAvailabilityPolicy(async () => {
      throw failure;
    });

    await policy.rememberAvailabilityShare('active-openai-share', 'openai');

    const work = vi.fn(async () => 'saved');
    await expect(policy.withAvailabilityPolicyMutation('openai', work)).rejects.toBe(failure);

    expect(work).not.toHaveBeenCalled();
    expect(readRegistry()).toEqual({
      shares: {
        'active-openai-share': 'openai',
      },
    });
  });

  it('aborts without pruning if the active account changes during a 404 NOT_FOUND response', async () => {
    const policy = createAvailabilityPolicy(async () => {
      state.ownerScope = 'owner-b';
      throw new ServerApiError('NOT_FOUND', 404, '请求失败 (404)');
    });

    await policy.rememberAvailabilityShare('stale-openai-share', 'openai');

    const work = vi.fn(async () => 'saved');
    await expect(policy.withAvailabilityPolicyMutation('openai', work)).rejects.toThrow('Provider share account changed');

    expect(work).not.toHaveBeenCalled();
    expect(readRegistry()).toEqual({
      shares: {
        'stale-openai-share': 'openai',
      },
    });
  });

  it('distinguishes API 404 NOT_FOUND from plain gateway 404 through createServerApiClient redaction', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const client = createServerApiClient({
      fetch: fetchMock,
      locale: () => 'zh-CN',
      auth: {
        getAccessToken: () => 'synthetic-token',
        refresh: async () => false,
        invalidateSession: async () => {},
      },
      log: { debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const policy = createAvailabilityPolicy(async (shareId) => {
      await client(`/api/device-link/provider-shares/availability/${encodeURIComponent(shareId)}/disable`, {
        baseUrl: 'https://fake.invalid',
        method: 'POST',
        body: {},
        allowedRedactedErrorCodes: ['NOT_FOUND'],
        redactErrorDetails: true,
      });
    });

    await policy.rememberAvailabilityShare('stale-openai-share', 'openai');

    fetchMock.mockResolvedValueOnce(new Response('Not Found', { status: 404 }));
    const blockedWork = vi.fn(async () => 'saved');
    await expect(policy.withAvailabilityPolicyMutation('openai', blockedWork))
      .rejects.toMatchObject({ statusCode: 404, code: 'HTTP_404' });
    expect(blockedWork).not.toHaveBeenCalled();
    expect(readRegistry()).toEqual({ shares: { 'stale-openai-share': 'openai' } });

    fetchMock.mockResolvedValueOnce(Response.json({ error: { code: 'NOT_FOUND', message: 'Share not found' } }, { status: 404 }));
    const allowedWork = vi.fn(async () => 'saved');
    await expect(policy.withAvailabilityPolicyMutation('openai', allowedWork)).resolves.toBe('saved');
    expect(allowedWork).toHaveBeenCalledTimes(1);
    expect(readRegistry()).toEqual({ shares: {} });
  });
});
