import { describe, expect, it } from 'vitest';

import { copilotModelsUrl } from '../modelDiscovery.js';
import {
  githubCopilotDomain,
  githubCopilotEnterpriseRuntimes,
  githubCopilotOAuth,
  normalizeGitHubEnterpriseDomain,
  providerOAuthContract,
  providerPresetOAuth,
} from '../providerPresetOAuth.js';
import type { OAuthDeviceCodeDescriptor } from '../types.js';

describe('GitHub Copilot on GitHub Enterprise', () => {
  it('accepts a tenant, domain or URL and rejects other hosts', () => {
    for (const input of ['acme', 'acme.ghe.com', ' https://ACME.ghe.com/ ', 'https://acme.ghe.com/login']) {
      expect(normalizeGitHubEnterpriseDomain(input)).toBe('acme.ghe.com');
    }
    for (const input of ['', 'github.com', 'ghe.com', 'a.b.ghe.com', 'http://acme.ghe.com', 'acme.ghe.com:8443', 'user@acme.ghe.com', 'acme.ghe.com.evil.test']) {
      expect(normalizeGitHubEnterpriseDomain(input)).toBeUndefined();
    }
  });

  it('keeps the existing github.com sign-in unchanged', () => {
    expect(githubCopilotOAuth()).toEqual(providerPresetOAuth('github-copilot'));
    expect(githubCopilotDomain(providerPresetOAuth('github-copilot')!)).toBe('github.com');
  });

  it('identifies an enterprise sign-in only for the Copilot client on a ghe.com tenant', () => {
    const oauth = githubCopilotOAuth('acme.ghe.com') as OAuthDeviceCodeDescriptor;
    expect(oauth).toMatchObject({
      deviceAuthorizationUrl: 'https://acme.ghe.com/login/device/code',
      tokenUrl: 'https://acme.ghe.com/login/oauth/access_token',
    });
    expect(githubCopilotDomain(oauth)).toBe('acme.ghe.com');
    expect(providerOAuthContract(oauth)).toBe('copilot');
    expect(providerOAuthContract({ ...oauth, clientId: 'other-client' })).toBeUndefined();
    expect(providerOAuthContract({ ...oauth, tokenUrl: 'https://other.ghe.com/login/oauth/access_token' })).toBeUndefined();
    expect(providerOAuthContract({ ...oauth, deviceAuthorizationUrl: 'https://acme.example.com/login/device/code',
      tokenUrl: 'https://acme.example.com/login/oauth/access_token' })).toBeUndefined();
  });

  it('moves inference and model discovery to the tenant Copilot API', () => {
    const runtimes = githubCopilotEnterpriseRuntimes({
      pi: { baseUrl: 'https://api.individual.githubcopilot.com', modelsUrl: 'https://api.individual.githubcopilot.com/models',
        models: [{ id: 'gpt-test', name: 'GPT', route: { baseUrl: 'https://api.individual.githubcopilot.com', wireProtocol: 'openai-responses' } }, { id: 'plain', name: 'Plain' }] },
    }, 'acme.ghe.com');
    expect(runtimes.pi).toMatchObject({
      baseUrl: 'https://copilot-api.acme.ghe.com', modelsUrl: 'https://copilot-api.acme.ghe.com/models',
      models: [{ id: 'gpt-test', route: { baseUrl: 'https://copilot-api.acme.ghe.com' } }, { id: 'plain' }],
    });
    expect(copilotModelsUrl('https://copilot-api.acme.ghe.com')?.href).toBe('https://copilot-api.acme.ghe.com/models');
    expect(copilotModelsUrl('https://copilot-api.acme.ghe.com.evil.test')).toBeUndefined();
    expect(copilotModelsUrl('https://copilot-api.a.b.ghe.com')).toBeUndefined();
  });
});
