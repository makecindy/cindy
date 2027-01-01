import { beforeEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { writeModelUsage } from '../../localDb/worker/opHandlers/modelUsageTx.js';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const migrateHarness = require('../../../../drizzle/scripts/0167_token_usage_harness.ts') as {
  run: (db: Database.Database) => void;
};

const state = vi.hoisted(() => ({
  user: 'member',
  text: null as string | null,
  allowed: true,
  client: null as unknown,
  calls: [] as unknown[],
  fail: false,
}));
vi.mock('electron', () => ({
  app: { getPath: () => '/fixture' },
  net: { fetch: async (url: string, init: RequestInit) => {
    expect(url).toBe('https://region.invalid/api/model-access/product-token-usage');
    expect(init.method).toBe('POST');
    state.calls.push(JSON.parse(String(init.body)));
    if (state.fail) throw new Error('Offline');
    return Response.json({ accepted: true });
  } },
}));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'zh-CN' }));
vi.mock('../../authManager.js', () => ({
  getAccessToken: () => null, getActiveAuthRealm: () => 'cn',
  getCurrentUserId: () => state.user,
  isLocalMode: () => false,
}));
vi.mock('../../analytics-settings-store.js', () => ({ isAnalyticsAllowed: () => state.allowed }));
vi.mock('../../clientEndpointsService.js', () => ({
  getClientEndpointForRealm: () => 'https://region.invalid',
}));
vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => state.client,
}));
vi.mock('../../utils/atomicWriteFile.js', () => ({
  readAtomicFileSync: () => state.text,
  atomicWriteFileSync: (_p: string, s: string) => {
    state.text = s;
  },
}));
import { BUNDLED_CATALOG, buildUserProvider } from '@cindy/model-providers';
import { getMagpieDiscoveredProviderIds, setActiveCatalog, setCustomProviders } from '../../maker-host/active-catalog.js';
import { captureModelChoice, reportTokenUsage, revokeAllTokenReporting } from '../reporting.js';
import { contribution, newGrant, publicModel, resolveModelFamily } from '../ledger.js';

beforeEach(() => {
  Object.assign(state, { user: 'member', text: null, allowed: true, calls: [], fail: false });
  setActiveCatalog(BUNDLED_CATALOG);
  setCustomProviders([]);
});
it('starts at consent, retries snapshots, attributes harness and auxiliary receipts, and isolates withdrawal and account switching', async () => {
  const db = new Database(':memory:');
  try {
    db.exec(
      readFileSync(
        new URL('../../../../drizzle/0154_daily_token_attribution.sql', import.meta.url),
        'utf8',
      ),
    );
    db.exec(
      readFileSync(
        new URL('../../../../drizzle/0155_account_usage_first_day.sql', import.meta.url),
        'utf8',
      ),
    );
    db.exec(`CREATE TABLE daily_model_usage(day TEXT,agent_kind TEXT,model TEXT,cost_currency TEXT,cost_amount REAL,
      acp_missing_price INTEGER, cost_is_approximate INTEGER,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_create_tokens INTEGER,
      updated_at INTEGER, PRIMARY KEY(day,agent_kind,model,cost_currency))`);
    db.exec(`CREATE TABLE auxiliary_usage_receipts(recorded_at INTEGER,day TEXT,provider_id TEXT,model TEXT,
      input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_create_tokens INTEGER)`);
    const day = new Date().toISOString().slice(0, 10);
    const addLegacy = db.prepare('INSERT INTO daily_token_attribution VALUES(?,?,?,?,?,?,?,?)');
    addLegacy.run(day, 'preset:magpie', 'provider', 'gpt-6.2-sol', 100, 10, 500, 3);
    migrateHarness.run(db);
    state.client = {
      userId: state.user,
      client: {
        query: (q: string, p: unknown[]) => db.prepare(q).all(...p),
        exec: async (q: string, p: unknown[] = []) => db.prepare(q).run(...p),
      },
    };
    await reportTokenUsage();
    const previous = JSON.parse(state.text!);
    const owner = Object.keys(previous)[0];
    expect(owner).toBe('503d7ee5e34c981f7411780d7586dbf38362615deec0b959e1f49a577269eb17');
    delete previous[owner].account;
    previous[owner].baseline = {};
    state.text = JSON.stringify(previous);
    await reportTokenUsage();
    expect(state.calls).toMatchObject([
      {
        version: 1,
        cells: [expect.objectContaining({ source: 'preset:magpie', billing: 'provider', harness: 'unknown', counts: [100, 10, 500, 3] })],
      },
    ]);
    state.calls = [];
    await reportTokenUsage();
    expect(state.calls).toHaveLength(0);
    const withOldChoices = JSON.parse(state.text!);
    withOldChoices[owner].account.choices[day] = ['h:codex:openai/gpt-6.2-sol'];
    state.text = JSON.stringify(withOldChoices);
    await captureModelChoice('gpt-6.2-sol', 'codex')?.();
    await captureModelChoice('gpt-6.2-sol', 'claude-code')?.();
    await captureModelChoice('auto')?.();
    await captureModelChoice('gpt-6.2-sol', 'codex')?.();
    const record = (recordedAt: number, inputTokens: number, cacheReadTokens: number,
      overrides: Partial<Parameters<typeof writeModelUsage>[1]> = {}) =>
      writeModelUsage(db, {
        day,
        agentKind: 'codex',
        model: 'gpt-6.2-sol',
        currency: 'USD',
        amount: 0,
        approximate: false,
        recordedAt,
        inputTokens,
        outputTokens: 0,
        cacheReadTokens,
        cacheCreateTokens: 0,
        attribution: { provider: 'preset:magpie', billingSource: 'provider' },
        ...overrides,
      });
    const start: number = JSON.parse(state.text!)[owner].account.startsAt;
    record(start - 1, 1000, 0);
    record(start, 3, 50);
    record(start, 5, 0, {
      agentKind: 'acp', model: 'gemini-4-neon-xhigh',
      attribution: { provider: 'plugin:cindy-antigravity-acp', harness: 'plugin:cindy-antigravity-acp', billingSource: 'unknown' },
    });
    record(start, 7, 0, {
      agentKind: 'acp', model: 'private-model-label',
      attribution: { provider: 'plugin:other', harness: 'INVALID PRIVATE ID', billingSource: 'unknown', modelFamily: 'mistral' },
    });
    record(start, 11, 0, { model: 'byok-private-organization/deepseek-v4p1-flash-1017' });
    await captureModelChoice('gemini-4-neon-xhigh', 'plugin:cindy-antigravity-acp')?.();
    await captureModelChoice('private-model-label', 'plugin:other', 'plugin:other', 'mistral')?.();
    await captureModelChoice('byok-private-organization/deepseek-v4p1-flash-1017', 'codex')?.();
    await captureModelChoice('byok-private-organization/gpt-6.2-sol', 'codex')?.();
    await captureModelChoice('byok-second-organization/gpt-6.2-sol', 'codex')?.();
    record(start, 13, 0, { model: 'minimax/minimax-m2.7' });
    record(start, 17, 0, { model: 'minimax/minimax-m2.7:free' });
    await captureModelChoice('minimax/minimax-m2.7', 'codex')?.();
    await captureModelChoice('minimax/minimax-m2.7:free', 'codex')?.();
    await captureModelChoice('minimax/minimax-m2.7:free[1m]', 'codex')?.();
    db.prepare(
      'INSERT INTO auxiliary_usage_receipts(recorded_at,day,provider_id,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens) VALUES(?,?,?,?,?,?,?,?,?)',
    ).run(Date.now(), day, 'private-origin.invalid', 'private-customer', 'auxiliary', 2, 0, 1, null);
    state.fail = true;
    await reportTokenUsage();
    state.fail = false;
    await reportTokenUsage();
    await reportTokenUsage();
    expect(state.calls).toHaveLength(3);
    expect(state.calls[0]).toEqual(state.calls[1]);
    expect(state.calls[0]).toMatchObject({ version: 1 });
    expect(state.calls[2]).toMatchObject({
      version: 2,
      choices: [
        { day, model: 'openai/gpt-6.2-sol', harness: 'codex', modelFamily: 'openai' },
        { day, model: 'openai/gpt-6.2-sol', harness: 'claude-code', modelFamily: 'openai' },
        { day, model: 'auto', harness: 'unknown', modelFamily: 'cindy' },
        { day, model: 'google/gemini-4-neon', harness: 'plugin:cindy-antigravity-acp', modelFamily: 'google' },
        { day, model: 'other', harness: 'plugin:other', modelFamily: 'mistral' },
        { day, model: 'byok', harness: 'codex', modelFamily: 'deepseek' },
        { day, model: 'byok', harness: 'codex', modelFamily: 'openai' },
        { day, model: 'minimax/minimax-m2.7', harness: 'codex', modelFamily: 'minimax' },
        { day, model: 'minimax/minimax-m2.7:free', harness: 'codex', modelFamily: 'minimax' },
      ],
      cells: expect.arrayContaining([
        expect.objectContaining({
          source: 'preset:magpie',
          billing: 'provider',
          harness: 'codex',
          modelFamily: 'openai',
          counts: [3, 0, 50, 0],
        }),
        expect.objectContaining({
          source: 'other',
          model: 'other',
          harness: 'auxiliary',
          modelFamily: 'other',
          counts: [2, 0, 1, 0],
        }),
        expect.objectContaining({
          source: 'plugin:cindy-antigravity-acp', harness: 'plugin:cindy-antigravity-acp',
          model: 'google/gemini-4-neon', modelFamily: 'google', billing: 'unknown', counts: [5, 0, 0, 0],
        }),
        expect.objectContaining({
          source: 'plugin:other', harness: 'plugin:other', model: 'other',
          modelFamily: 'mistral', billing: 'unknown', counts: [7, 0, 0, 0],
        }),
        expect.objectContaining({ model: 'byok', modelFamily: 'deepseek', counts: [11, 0, 0, 0] }),
        expect.objectContaining({ model: 'minimax/minimax-m2.7', counts: [13, 0, 0, 0] }),
        expect.objectContaining({ model: 'minimax/minimax-m2.7:free', counts: [17, 0, 0, 0] }),
      ]),
    });
    expect(JSON.stringify(state.calls)).not.toMatch(/private-origin|private-customer|private-model-label|private-organization|second-organization|member/);
    const lateChoice = captureModelChoice('unknown', 'pi');
    state.user = 'second';
    await lateChoice?.();
    await reportTokenUsage();
    expect(state.calls).toHaveLength(3);
    state.user = 'member';
    state.allowed = false;
    revokeAllTokenReporting();
    db.exec('UPDATE daily_token_attribution SET input_tokens=input_tokens+1');
    await reportTokenUsage();
    await reportTokenUsage();
    expect(state.calls).toHaveLength(3);
    expect(state.text).toBe('{}');
    state.allowed = true;
    await reportTokenUsage();
    expect(state.calls).toHaveLength(3);
  } finally {
    db.close();
  }
});

it('retains bundled, runtime official, built-in auxiliary/embedding, and unwrapped public models while blocking private and BYOK IDs', () => {
  expect(publicModel('glm-5.4')).toBe('glm-5.4');
  expect(publicModel('glm-5.4[1m]')).toBe('glm-5.4');
  expect(publicModel('GLM-5.4')).toBe('glm-5.4');
  expect(publicModel('k3.1-pro')).toBe('moonshotai/kimi-k3.1-pro');
  expect(publicModel('qwen3-coder-next')).toBe('qwen3-coder-next');
  expect(publicModel('ark-code-latest')).toBe('ark-code-latest');
  expect(publicModel('LongCat-2.0')).toBe('longcat/LongCat-2.0');
  expect(publicModel('deepseek-v4.1-flash-20261017')).toBe('deepseek/deepseek-v4.1-flash');
  expect(publicModel('cindy/auto-review')).toBe('cindy/auto-review');
  expect(publicModel('cindy/web-search')).toBe('cindy/web-search');
  expect(publicModel('codex-auto-review')).toBe('codex-auto-review');
  expect(publicModel('text-embedding-3-small')).toBe('openai/text-embedding-3-small');
  expect(publicModel('voyage/voyage-4')).toBe('voyage/voyage-4');
  expect(publicModel('byok-org1/claude-opus-4-7')).toBe('byok');
  expect(publicModel('private-custom-model')).toBe('other');
  expect(publicModel('unknown')).toBe('unknown');

  const newerCatalog = {
    ...BUNDLED_CATALOG,
    presets: [
      ...(BUNDLED_CATALOG.presets ?? []),
      {
        id: 'future-preset',
        name: 'Future Preset',
        models: [{ id: 'future-public-model', name: 'Future Public Model' }],
      },
    ],
  } as unknown as typeof BUNDLED_CATALOG;
  expect(publicModel('future-public-model')).toBe('other');
  expect(publicModel('future-public-model', newerCatalog)).toBe('future-public-model');
});

it.each([
  ['claude-opus-5.5', 'anthropic/claude-opus-5-5'],
  ['global.anthropic.claude-opus-5-5', 'anthropic/claude-opus-5-5'],
  ['gemini-4-neon-xhigh', 'google/gemini-4-neon'],
  ['xai/grok-4.7-build-fast', 'xai/grok-4.7-build-fast'],
  ['deepseek-v4p1-flash-1017', 'aliyun-model-studio-global/deepseek-v4.1-flash-1017'],
  ['US.anthropic.claude-opus-5.5-v1:0[1m]', 'anthropic/claude-opus-5-5'],
  ['workers-ai/@cf/deepseek-ai/deepseek-v4p1-flash-20261017', 'deepseek-ai/DeepSeek-V4.1-Flash'],
  ['deepseek/deepseek-flash:discount', 'deepseek/deepseek-v4.1-flash'],
  ['deepseek/deepseek-flash:discount[1m]', 'deepseek/deepseek-v4.1-flash'],
  ['deepseek/deepseek-v4.1-flash-promo', 'deepseek/deepseek-v4.1-flash'],
  ['deepseek/deepseek-v4.1-flash-promo-60', 'deepseek/deepseek-v4.1-flash'],
  ['deepseek/deepseek-v4-flash-promo', 'deepseek/deepseek-v4-flash'],
  ['byok-org1/deepseek-flash:discount', 'byok'],
  ['byok-org1/deepseek-v4.1-flash-promo', 'byok'],
  ['private-custom-model:discount', 'other'],
  ['private-custom-model-promo', 'other'],
])('normalizes the public model variant %s', (raw, expected) => {
  expect(publicModel(raw)).toBe(expected);
});

it('keeps models listed only in the delivered recognition list public instead of reporting them as custom', () => {
  const registry = BUNDLED_CATALOG.modelRegistry!;
  const gated = {
    ...BUNDLED_CATALOG,
    modelRegistry: {
      ...registry,
      modelIdentity: {
        ...registry.modelIdentity!,
        models: [...(registry.modelIdentity!.models ?? []), { id: 'claude-opus-9-1', name: 'Opus 9.1' }],
      },
    },
  };
  expect(publicModel('claude-opus-9-1')).toBe('other');
  expect(publicModel('claude-opus-9-1', gated)).toBe('claude-opus-9-1');
  expect(publicModel('claude-opus-9-1[1m]', gated)).toBe('claude-opus-9-1');
  expect(resolveModelFamily('claude-opus-9-1', publicModel('claude-opus-9-1', gated), undefined, gated)).toBe('anthropic');
});

it('classifies new model codenames from the model families delivered with the catalog', () => {
  const registry = BUNDLED_CATALOG.modelRegistry!;
  const catalog = {
    ...BUNDLED_CATALOG,
    modelRegistry: {
      ...registry,
      modelIdentity: {
        ...registry.modelIdentity!,
        families: [
          { id: 'newco', label: 'NewCo', vendors: ['new-vendor'], groups: ['new-group'] },
          ...registry.modelIdentity!.families,
        ],
      },
      baseModels: [
        { id: 'new-vendor/codename', aliases: [], defaults: { group: 'new-group' } },
        { id: 'plain-codename', aliases: [], defaults: { group: 'new-group' } },
      ],
      models: [
        { id: 'router/deployment', name: 'Codename', modelRef: 'new-vendor/codename', routes: [] },
      ],
    },
  };
  expect(resolveModelFamily('router/deployment', publicModel('router/deployment', catalog), undefined, catalog)).toBe('newco');
  expect(resolveModelFamily('plain-codename', publicModel('plain-codename', catalog), undefined, catalog)).toBe('newco');
  expect(resolveModelFamily('router/deployment', publicModel('router/deployment'))).toBe('other');
  expect(resolveModelFamily('private-route', 'other', undefined, catalog, 'my-private-org')).toBe('other');
});

it.each([
  { owners: ['x-ai-prod'], family: 'xai' },
  { owners: ['z-ai-cn'], family: 'glm' },
  { owners: [' X-AI-GROK.prod_eu ', 'x-ai-prod'], family: 'xai' },
  { owners: ['x-ai-prod', 'openai'], family: 'mixed' },
  { owners: ['openai', 'z-ai-cn'], family: 'mixed' },
  { owners: ['x-ai-prod', 'z-ai-cn'], family: 'mixed' },
  { owners: ['team-x-ai-prod'], family: 'other' },
  { owners: ['z-aicn'], family: 'other' },
  { owners: ['anthropic-prod', 'unknown-prod'], family: 'anthropic' },
])('classifies Magpie owners $owners as $family', ({ owners, family }) => {
  expect(resolveModelFamily('deployment', 'other', owners)).toBe(family);
});

it('recognizes mixed Magpie owners on a known model', () => {
  expect(resolveModelFamily('gpt-6.2-sol', 'openai/gpt-6.2-sol', ['openai', 'z-ai-cn'])).toBe('mixed');
  expect(resolveModelFamily('gpt-6.2-sol', 'openai/gpt-6.2-sol', ['z-ai-cn'])).toBe('openai');
});

it('classifies closed modelFamily for Magpie owned_by, BYOK stems, and opaque choices without leaking private labels', async () => {
  const secret = '11'.repeat(32);
  const day = new Date().toISOString().slice(0, 10);
  const grant = newGrant(secret, day, []);
  const magpieHints = new Map<string, readonly string[]>([
    ['team-alpha', ['anthropic']],
    ['smart-router', ['magpie']],
    ['gpt-6.2-sol', ['magpie']],
    ['multi-backend', ['anthropic', 'openai']],
    ['opaque-internal', ['corp-internal-gateway']],
  ]);
  const makeRow = (provider: string, model: string) => ({
    day,
    provider,
    billing: 'provider',
    model,
    harness: 'claude-code',
    ordinary: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
  });

  expect(contribution(grant, makeRow('preset:magpie', 'team-alpha'), { magpieHints })).toMatchObject({
    source: 'preset:magpie',
    model: 'other',
    modelFamily: 'anthropic',
  });
  expect(contribution(grant, makeRow('preset:magpie', 'smart-router'), { magpieHints })).toMatchObject({
    source: 'preset:magpie',
    model: 'other',
    modelFamily: 'mixed',
  });
  expect(contribution(grant, makeRow('preset:magpie', 'gpt-6.2-sol'), { magpieHints })).toMatchObject({
    model: 'openai/gpt-6.2-sol',
    modelFamily: 'mixed',
  });
  expect(resolveModelFamily('gpt-6.2-sol', 'gpt-6.2-sol', ['magpie'])).toBe('mixed');
  expect(contribution(grant, makeRow('preset:magpie', 'multi-backend'), { magpieHints })).toMatchObject({
    source: 'preset:magpie',
    model: 'other',
    modelFamily: 'mixed',
  });
  expect(contribution(grant, makeRow('preset:magpie', 'opaque-internal'), { magpieHints })).toMatchObject({
    source: 'preset:magpie',
    model: 'other',
    modelFamily: 'other',
  });
  expect(contribution(grant, makeRow('custom-proxy', 'team-alpha'), { magpieHints })).toMatchObject({
    source: 'other',
    model: 'other',
    modelFamily: 'other',
  });
  expect(resolveModelFamily('byok-kimi-org/claude-opus-4-7', 'other')).toBe('anthropic');
  expect(resolveModelFamily('byok-org1/internal-secret', 'other')).toBe('other');
  expect(resolveModelFamily('gpt-6.2-sol', 'openai/gpt-6.2-sol', ['anthropic'])).toBe('openai');
  expect(resolveModelFamily('deployment', 'other', ['team-claude'])).toBe('other');
  expect(resolveModelFamily('deployment', 'other', ['anthropic-prod'])).toBe('anthropic');
  expect(resolveModelFamily('deployment', 'other', ['other', 'anthropic'])).toBe('anthropic');
  expect(resolveModelFamily('deployment', 'other', ['unknown-owner'], undefined, 'anthropic')).toBe('anthropic');
  for (const [owner, family] of [['vertexai', 'google'], ['vertex_ai', 'google'], ['dashscope', 'qwen'], ['bailian', 'qwen'], ['bigmodel', 'glm'], ['volcengine', 'seed'], ['doubao', 'seed']] as const) {
    expect(resolveModelFamily('deployment', 'other', [owner]), owner).toBe(family);
  }
  expect(resolveModelFamily('dashscope/kimi-k2.9-preview', 'other', ['dashscope'])).toBe('kimi');
  expect(resolveModelFamily('nvidia/llama-3.1-nemotron-70b-instruct', 'other')).toBe('nvidia');
  expect(resolveModelFamily('meta.llama3-1-70b-instruct-v1:0', 'other')).toBe('meta');
  expect(resolveModelFamily('us.meta.llama4-scout-17b-instruct-v1:0', 'other')).toBe('meta');

  const magpieProvider = buildUserProvider(
    {
      id: 'my-magpie',
      name: 'Private Magpie Label',
      runtimes: {
        'claude-code': {
          baseUrl: 'http://127.0.0.1:18080/v1',
          models: [
            { id: 'team-alpha', name: 'Team Alpha', discoveredSource: { kind: 'magpie', providerId: 'anthropic', label: 'Secret Team Label' } },
            { id: 'smart-router', name: 'Smart Router', discoveredSource: { kind: 'magpie', providerId: 'magpie', label: 'Secret Router Label' } },
            { id: 'gpt-6.2-sol', name: 'Public Alias', discoveredSource: { kind: 'magpie', providerId: 'magpie' } },
          ],
        },
      },
    },
    { presets: BUNDLED_CATALOG.presets },
  );
  setCustomProviders([magpieProvider]);
  expect(getMagpieDiscoveredProviderIds('my-magpie').get('gpt-6.2-sol')).toEqual(['magpie']);
  const db = new Database(':memory:');
  try {
    db.exec(
      readFileSync(
        new URL('../../../../drizzle/0154_daily_token_attribution.sql', import.meta.url),
        'utf8',
      ),
    );
    db.exec(
      readFileSync(
        new URL('../../../../drizzle/0155_account_usage_first_day.sql', import.meta.url),
        'utf8',
      ),
    );
    db.exec(`CREATE TABLE daily_model_usage(day TEXT,agent_kind TEXT,model TEXT,cost_currency TEXT,cost_amount REAL,
      cost_is_approximate INTEGER,input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_create_tokens INTEGER,
      updated_at INTEGER, PRIMARY KEY(day,agent_kind,model,cost_currency))`);
    db.exec(`CREATE TABLE auxiliary_usage_receipts(recorded_at INTEGER,day TEXT,provider_id TEXT,model TEXT,
      input_tokens INTEGER,output_tokens INTEGER,cache_read_tokens INTEGER,cache_create_tokens INTEGER)`);
    migrateHarness.run(db);
    state.client = {
      userId: state.user,
      client: {
        query: (q: string, p: unknown[]) => db.prepare(q).all(...p),
        exec: async (q: string, p: unknown[] = []) => db.prepare(q).run(...p),
      },
    };
    await captureModelChoice('team-alpha', 'claude-code', 'my-magpie')?.();
    await captureModelChoice('smart-router', 'claude-code', 'my-magpie')?.();
    await captureModelChoice('gpt-6.2-sol', 'claude-code', 'my-magpie')?.();
    setCustomProviders([]);
    await captureModelChoice('gpt-6.2-sol', 'claude-code')?.();
    await reportTokenUsage();
    expect(state.calls).toEqual([
      {
        version: 2,
        cells: [],
        choices: [
          { day, model: 'other', harness: 'claude-code', modelFamily: 'anthropic' },
          { day, model: 'other', harness: 'claude-code', modelFamily: 'mixed' },
          { day, model: 'openai/gpt-6.2-sol', harness: 'claude-code', modelFamily: 'mixed' },
        ],
      },
    ]);
    expect(JSON.stringify(state.calls)).not.toMatch(/team-alpha|smart-router|Secret|my-magpie|18080/);
  } finally {
    db.close();
  }
});
