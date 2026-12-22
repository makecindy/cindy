import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ serverApiFetch: vi.fn() }));

vi.mock('../../serverApiClient.desktop', () => ({
  ServerApiError: class ServerApiError extends Error {
    constructor(
      public readonly code: string,
      public readonly statusCode: number,
      message: string,
    ) {
      super(message);
      this.name = 'ServerApiError';
    }
  },
  serverApiFetch: mocks.serverApiFetch,
}));
const endpoint = vi.hoisted(() => vi.fn(() => 'https://skills.example.com'));
vi.mock('../../clientEndpointsService', () => ({ getClientEndpoint: endpoint }));
vi.mock('../../appCapabilities.js', () => ({ requireAppCapability: () => undefined }));

import { skillhubApiFetch } from '../hubApi';

describe('skillhubApiFetch', () => {
  beforeEach(() => {
    mocks.serverApiFetch.mockReset();
    endpoint.mockClear();
  });

  it('给 serverApiFetch 传 logLabel=/api/skills-hub（不外泄 skill 身份）', async () => {
    mocks.serverApiFetch.mockResolvedValueOnce({ ok: true });
    await skillhubApiFetch('/api/skills-hub/skills/secret-skill-name');
    const opts = mocks.serverApiFetch.mock.calls[0]?.[1] ?? {};
    expect(opts.logLabel).toBe('/api/skills-hub');
    expect(opts.redactErrorDetails).toBeUndefined();
    expect(endpoint).toHaveBeenCalledTimes(1);
    expect(opts.baseUrl?.()).toBe('https://skills.example.com');
    expect(endpoint).toHaveBeenCalledTimes(2);
    expect(endpoint).toHaveBeenCalledWith('cindySkillHubApiBaseUrl');
  });

  it('缺失 Cindy Skill Hub 端点时关闭云端能力且不发起相对请求', async () => {
    endpoint.mockReturnValueOnce('');

    await expect(skillhubApiFetch('/api/skills-hub/skills')).rejects.toMatchObject({
      name: 'ServerApiError',
      code: 'UNSUPPORTED_CAPABILITY',
      statusCode: 0,
    });
    expect(mocks.serverApiFetch).not.toHaveBeenCalled();
  });

  it('调用方显式传的 logLabel 优先', async () => {
    mocks.serverApiFetch.mockResolvedValueOnce({ ok: true });
    await skillhubApiFetch('/api/skills-hub/skills/x', { logLabel: '/api/skills-hub/skills' });
    expect(mocks.serverApiFetch.mock.calls[0]?.[1]?.logLabel).toBe('/api/skills-hub/skills');
  });
});
