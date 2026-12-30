import fs from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildUserProvider } from '@cindy/model-providers';
import { ownerScopedUserDataPath } from '../../appSessionState.js';
import { withCrossProcessLock } from '../../device-link/crossProcessLock.js';
import { setCustomProviders } from '../../maker-host/active-catalog.js';
import { resolveSavedProbeSpec, runProviderProbe, setDiagnosticsKeyReader } from '../../maker-host/provider-diagnostics.js';
import {
  fetchProviderModels, invalidateOpenAiModelList, openAiModelsRequestKey, recentOpenAiModelList,
} from '../../maker-host/provider-model-fetch.js';
import { setCustomProviderKeyReader } from '../../maker-host/provider-route.js';
import { createLocalOpenAiAccounts, type OpenAiAccountCredentialSealer } from '../localOpenAiAccountsCore.js';

const sealer: OpenAiAccountCredentialSealer = {
  isEncryptionAvailable: () => true,
  encryptString: plain => Buffer.from('sealed:' + plain),
  decryptString: sealed => {
    const text = sealed.toString();
    if (!text.startsWith('sealed:')) throw new Error('unreadable');
    return text.slice('sealed:'.length);
  },
};

const create = (seal = sealer) => createLocalOpenAiAccounts({
  sealer: seal,
  diagnostics: { resolveSavedProbeSpec, runProviderProbe },
  models: { fetchProviderModels, invalidateOpenAiModelList, openAiModelsRequestKey, recentOpenAiModelList },
});

function list(ids: string[]): Response {
  return new Response(JSON.stringify({ object: 'list', data: ids.map(id => ({ object: 'model', id })) }), { status: 200 });
}

function setup(id: string) {
  const provider = buildUserProvider({ id, name: 'Fixture', auth: { method: 'apiKey' }, runtimes: {
    codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses',
      models: [{ id: 'gpt-5-nano', name: 'GPT-5 nano' }] },
  } });
  setCustomProviders([provider]);
  setCustomProviderKeyReader(() => 'FAKE-group-key');
  setDiagnosticsKeyReader(() => 'FAKE-group-key');
  return provider;
}

const exhausted = vi.fn<typeof fetch>(async (_url, init) =>
  init?.method === 'GET' ? list(['gpt-5-nano']) : new Response('{"error":{"code":"credit_balance_exhausted"}}', { status: 429 }));

afterEach(() => {
  exhausted.mockClear();
  setCustomProviderKeyReader(() => null);
  setDiagnosticsKeyReader(() => null);
  setCustomProviders([]);
});

describe('local OpenAI account health core', () => {
  it('seals the credential with the injected sealer and only verifies holds it can open', async () => {
    const id = 'openai-core-sealer';
    const provider = setup(id);
    const accounts = create();
    await expect(accounts.testOpenAiGroupApiAccount(id, exhausted)).resolves.toMatchObject({ ok: false, code: 'QUOTA_EXCEEDED' });
    const file = JSON.parse(fs.readFileSync(ownerScopedUserDataPath('openai-account-health.json'), 'utf8'));
    expect(Buffer.from(file.blocked[id + ':codex'].credential, 'base64').toString()).toMatch(/^sealed:/);
    expect(accounts.openAiGroupAccountResult(provider).checks?.[0]).toMatchObject({ agent: 'codex', blocked: true });
    const unreadable = create({ ...sealer, decryptString: () => { throw new Error('unreadable'); } });
    expect(unreadable.localOpenAiKeyChecks().some(row => row.providerId === id)).toBe(false);
  });

  it('refuses a probe hold whose caller is revoked while the health file lock is held', async () => {
    const id = 'openai-core-lock';
    setup(id);
    const accounts = create();
    const changed = vi.fn();
    accounts.setOpenAiGroupAccountChangedListener(changed);
    const path = ownerScopedUserDataPath('openai-account-health.json');
    const before = fs.existsSync(path) ? fs.readFileSync(path) : null;
    const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const holder = withCrossProcessLock(path + '.lock', { label: 'test-health', waitMs: 10_000 }, async () => {
      locked.resolve();
      await release.promise;
    });
    await locked.promise;
    let checks = 0, revoked = false;
    const control = {
      canWrite: () => !revoked,
      assertWritable: () => { checks++; if (revoked) throw new Error('caller revoked'); },
    };
    const refused = expect(accounts.testOpenAiGroupApiAccount(id, exhausted, undefined, control)).rejects.toThrow('caller revoked');
    try {
      await vi.waitFor(() => expect(checks).toBeGreaterThanOrEqual(3));
      revoked = true;
      await refused;
    } finally {
      release.resolve();
      await holder;
    }
    expect(fs.existsSync(path) ? fs.readFileSync(path) : null).toEqual(before);
    expect(changed).not.toHaveBeenCalled();
  });

  it('does not probe or write for an aborted caller and never shares a caller probe', async () => {
    const id = 'openai-core-abort';
    setup(id);
    const accounts = create();
    const aborted = new AbortController();
    aborted.abort();
    const control = { signal: aborted.signal, canWrite: () => true, assertWritable() {} };
    await expect(accounts.testOpenAiGroupApiAccount(id, exhausted, undefined, control)).resolves.toEqual({ ok: false, code: 'UNKNOWN' });
    await expect(accounts.testOpenAiGroupApiAccount(id, undefined, undefined, { canWrite: () => true, assertWritable() {} }))
      .resolves.toEqual({ ok: false, code: 'UNKNOWN' });
    expect(exhausted).not.toHaveBeenCalled();
    const live = { canWrite: () => true, assertWritable() {} };
    let finish!: (value: Response) => void;
    const started = Promise.withResolvers<void>();
    const slow = vi.fn<typeof fetch>((_url, init) => {
      if (init?.method === 'GET') return Promise.resolve(list(['gpt-5-nano']));
      started.resolve();
      return new Promise(resolve => { finish = resolve; });
    });
    const unchecked = accounts.testOpenAiGroupApiAccount(id, slow);
    await started.promise;
    const checked = accounts.testOpenAiGroupApiAccount(id, exhausted, undefined, live);
    await expect(checked).resolves.toMatchObject({ ok: false, code: 'QUOTA_EXCEEDED' });
    expect(exhausted.mock.calls.some(([, init]) => init?.method !== 'GET')).toBe(true);
    finish(new Response('{"status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"ok"}]}]}', { status: 200 }));
    await unchecked;
  });
});
