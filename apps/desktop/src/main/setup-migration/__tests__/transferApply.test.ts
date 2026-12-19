import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { SetupTransferApplyDeps } from '../transferApply.js';
import { applySetupPlan, type SetupApplyDeps } from '../apply.js';
import { buildSetupPlan } from '../plan.js';
import { captureSetupExecution, type SetupExecution } from '../setupExecutionCore.js';
import { negotiateSetupTransfer, requestSetupTransfer } from '../transfer.js';
import { planInputs, plugin, snapshot } from './fixtures.js';

const source = snapshot({
  transfer: 1,
  providers: [{ id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', runtimes: {} } }],
  plugins: [plugin({ ghostId: 'gmail', setupReady: true, hasUserSecrets: true })],
  hints: { builtinKeys: ['brave', 'tavily'], imChannels: [], sshHostCount: 2 },
  sshHosts: [
    { id: 'web', displayName: 'Web', hostname: 'web.example.com', port: 22, user: 'deploy', hostKey: null },
    { id: 'db', displayName: 'DB', hostname: '10.0.0.5', port: 22, user: 'root', hostKey: null },
  ],
});

function setup(transfer: Partial<SetupTransferApplyDeps> = {}, sourceSnapshot = source) {
  const plan = buildSetupPlan(
    planInputs({
      snapshot: sourceSnapshot,
      ghosts: [{ ghostId: 'gmail', namespace: null, instanceKey: '_root__gmail', enabled: true, builtin: false }],
      builtinKeys: new Set(['tavily']),
    }),
  );
  const writes: string[] = [];
  const deps: SetupTransferApplyDeps = {
    transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async ({ onCode }) => {
      onCode('123456');
      return {
        secrets: {
          providers: [{ id: 'or', config: { id: 'or', runtimes: {} }, keys: { codex: 'sk-test-only' } }],
          mcpServers: [],
          builtinKeys: [{ id: 'brave', value: 'BSA-test' }],
          plugins: [{ ghostId: 'gmail', namespace: null, secrets: { api_key: 'k-test' } }],
        },
        ssh: [
          { host: 'web', outcome: 'added' as const },
          { host: 'db', outcome: 'failed' as const, code: 'SSH_CONNECT_FAILED' },
        ],
      };
    }),
    createProvider: vi.fn(async (config, keys) => {
      writes.push(`provider:${String(config.id)}:${Object.keys(keys).join(',')}`);
      return 'done' as const;
    }),
    createMcpServer: vi.fn<SetupTransferApplyDeps['createMcpServer']>(async () => ({ configurationSaved: true, token: 'not-requested', refreshError: null })),
    hasBuiltinKey: (id) => id === 'tavily',
    storeBuiltinKey: vi.fn((id: string) => {
      writes.push(`builtin:${id}`);
      return true;
    }),
    pluginInstanceKey: (ghostId) => (ghostId === 'gmail' ? '_root__gmail' : null),
    storePluginSecrets: vi.fn((instanceKey: string, values: Record<string, string>) => {
      writes.push(`plugin:${instanceKey}:${Object.keys(values).join(',')}`);
      return 1;
    }),
    generateSshKey: vi.fn(async () => ({ privateKeyPath: '/home/new/.ssh/cindy', publicKey: 'ssh-ed25519 AAAA new' })),
    addSshHost: vi.fn(async (host, identityFile) => {
      writes.push(`ssh:${host.id}:${identityFile}`);
      return { outcome: 'done' as const };
    }),
    ...transfer,
  };
  const applyDeps = {
    marketNames: async () => new Set<string>(),
    addMarketSource: vi.fn(),
    pluginDetail: vi.fn(),
    installPlugin: vi.fn(),
    findGhost: () => null,
    setPluginEnabled: vi.fn(),
    windowPrompt: vi.fn(),
    installSkill: vi.fn(),
    setSkillEnabled: vi.fn(),
    findSkill: vi.fn(),
    settingsGroup: () => null,
    pluginSetupMissing: () => null,
    assertCurrent: () => {},
    transfer: deps,
  } as unknown as SetupApplyDeps;
  return { plan, deps, applyDeps, writes };
}

describe('setup keys and SSH step', () => {
  it('writes copied keys through this computer, keeps its own, and checks every server', async () => {
    const { plan, deps, applyDeps, writes } = setup();
    expect(plan.secrets?.items.map((item) => `${item.kind}:${item.ref}`)).toEqual([
      'provider:or',
      'builtin:brave',
      'plugin:plugin:_root:gmail',
    ]);
    const codes: string[] = [];
    const result = await applySetupPlan(
      {
        plan,
        snapshot: source,
        keys: new Set(['provider:or', 'secrets', 'ssh:web', 'ssh:db']),
        approvedPluginKeys: new Set(),
        emit: (progress) => {
          if (progress.confirmCode) codes.push(progress.confirmCode);
        },
      },
      applyDeps,
    );
    expect(deps.transfer).toHaveBeenCalledTimes(1);
    expect(vi.mocked(deps.transfer).mock.calls[0][0]).toMatchObject({
      secrets: { providers: ['or'], builtinKeys: ['brave'], plugins: [{ ghostId: 'gmail', namespace: null }] },
      ssh: { publicKey: 'ssh-ed25519 AAAA new', hosts: ['web', 'db'] },
    });
    expect(codes).toEqual(['123456']);
    expect(writes).toEqual([
      'provider:or:codex',
      'builtin:brave',
      'plugin:_root__gmail:api_key',
      'ssh:web:/home/new/.ssh/cindy',
    ]);
    expect(result.handledKeys).toEqual(['provider:or']);
    expect(result.results).toEqual(
      expect.arrayContaining([
        { key: 'secrets', outcome: 'done' },
        { key: 'provider:or', outcome: 'done' },
        { key: 'ssh:web', outcome: 'done' },
        { key: 'ssh:db', outcome: 'failed', code: 'SSH_CONNECT_FAILED' },
      ]),
    );
    expect(result.checklist.filter((item) => item.kind === 'ssh-host')).toEqual([
      { id: 'ssh-host:db', kind: 'ssh-host', label: 'DB', ref: 'db' },
    ]);
  });

  it('keeps credential-bearing connections retryable when the other computer declines', async () => {
    const sourceWithMcp = snapshot({
      ...source,
      mcpServers: [{ id: 'docs', name: 'Docs', transport: 'http', url: 'https://example.test/mcp', headers: {}, hasToken: true }],
    });
    const { plan, applyDeps, writes } = setup({
      transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => {
        throw new Error('SETUP_TRANSFER_DECLINED');
      }),
    }, sourceWithMcp);
    const result = await applySetupPlan(
      { plan, snapshot: sourceWithMcp, keys: new Set(['provider:or', 'mcp:docs', 'secrets', 'ssh:web']), approvedPluginKeys: new Set(), emit: () => {} },
      applyDeps,
    );
    expect(writes).toEqual([]);
    expect(result.handledKeys).toEqual(['provider:or', 'mcp:docs']);
    expect(result.results).toEqual([
      { key: 'secrets', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' },
      { key: 'provider:or', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' },
      { key: 'mcp:docs', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' },
      { key: 'ssh:web', outcome: 'failed', code: 'SETUP_TRANSFER_DECLINED' },
    ]);
    expect(result.checklist.map((item) => item.id)).toEqual(
      expect.arrayContaining(['provider-key:or', 'mcp-token:docs', 'builtin-key:brave', 'ssh-host:web']),
    );
  });

  it('reports unfinished plugin keys even when other keys were written', async () => {
    const { plan, deps, applyDeps } = setup({ pluginInstanceKey: () => null });
    const result = await applySetupPlan(
      { plan, snapshot: source, keys: new Set(['provider:or', 'secrets']), approvedPluginKeys: new Set(), emit: () => {} },
      applyDeps,
    );
    expect(deps.storeBuiltinKey).toHaveBeenCalled();
    expect(deps.storePluginSecrets).not.toHaveBeenCalled();
    expect(result.results).toContainEqual({ key: 'secrets', outcome: 'failed', code: 'CREDENTIAL_STORAGE_FAILED' });
  });
});

describe('MCP saved and failed migration results', () => {
  it.each([
    ['failed', null, 'CREDENTIAL_STORAGE_FAILED'],
    ['saved', 'PERMISSION_DENIED', 'PERMISSION_DENIED'],
    ['failed', 'INTERNAL', 'INTERNAL'],
    ['not-requested', null, null],
  ] as const)('keeps handled separate from outcome for token %s / refresh %s', async (token, refreshError, expectedCode) => {
    const mcpSource = snapshot({
      transfer: 1,
      mcpServers: [{ id: 'docs', name: 'Docs', transport: 'http', url: 'https://example.test/mcp', headers: {}, hasToken: true }],
    });
    const plan = buildSetupPlan(planInputs({ snapshot: mcpSource }));
    const createMcpServer = vi.fn<SetupTransferApplyDeps['createMcpServer']>(async () => ({ configurationSaved: true, token, refreshError }));
    const { applyDeps } = setup({
      createMcpServer,
      transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
        secrets: { providers: [], mcpServers: [{ id: 'docs', url: 'https://example.test/mcp', headers: {}, token: token === 'not-requested' ? null : 'fake-token' }], builtinKeys: [], plugins: [] },
        ssh: [],
      })),
    });
    const result = await applySetupPlan({ plan, snapshot: mcpSource, keys: new Set(['secrets', 'mcp:docs']), approvedPluginKeys: new Set(), emit: () => {} }, applyDeps);
    expect(createMcpServer).toHaveBeenCalledTimes(1);
    expect(result.handledKeys).toEqual(['mcp:docs']);
    expect(result.results).toEqual([
      token === 'failed' ? { key: 'secrets', outcome: 'failed', code: 'CREDENTIAL_STORAGE_FAILED' } : { key: 'secrets', outcome: 'done' },
      expectedCode ? { key: 'mcp:docs', outcome: 'failed', code: expectedCode } : { key: 'mcp:docs', outcome: 'done' },
    ]);
  });
});


describe('MCP checklist evidence from this transfer', () => {
  it.each([
    { name: 'headers', kinds: { bearer: false, headers: true, url: false }, token: 'not-requested', headers: true, url: 'https://example.test/mcp', copied: true },
    { name: 'bearer', kinds: { bearer: true, headers: false, url: false }, token: 'saved', headers: false, url: 'https://example.test/mcp', copied: true },
    { name: 'combination', kinds: { bearer: true, headers: true, url: false }, token: 'saved', headers: true, url: 'https://example.test/mcp', copied: true },
    { name: 'failed writer', kinds: { bearer: true, headers: true, url: false }, token: 'failed', headers: true, url: 'https://example.test/mcp', copied: false },
    { name: 'missing bearer', kinds: { bearer: true, headers: false, url: false }, token: 'not-requested', headers: false, url: 'https://example.test/mcp', copied: false },
    { name: 'missing headers', kinds: { bearer: false, headers: true, url: false }, token: 'not-requested', headers: false, url: 'https://example.test/mcp', copied: false },
    { name: 'URL fact', kinds: { bearer: false, headers: false, url: true }, token: 'not-requested', headers: false, url: 'https://example.test/mcp?key=fake', copied: false },
    { name: 'URL changed since preview', kinds: { bearer: true, headers: false, url: false }, token: 'saved', headers: false, url: 'https://example.test/mcp?key=fake', copied: false },
    { name: 'old unknown source', kinds: undefined, token: 'saved', headers: true, url: 'https://example.test/mcp', copied: false },
  ] as const)('$name only marks complete with current complete non-URL evidence', async ({ kinds, token, headers, url, copied }) => {
    const current = snapshot({ transfer: 1, mcpServers: [{ id: 'docs', name: 'Docs', transport: 'http', url: 'https://example.test/mcp', headers: {}, hasToken: true, ...(kinds ? { credentialKinds: kinds } : {}) }] });
    const plan = buildSetupPlan(planInputs({ snapshot: current }));
    const createMcpServer = vi.fn<SetupTransferApplyDeps['createMcpServer']>(async () => ({ configurationSaved: true, token, refreshError: 'INTERNAL' }));
    const transferHeaders: Record<string, string> = headers ? { 'X-Key': 'fake' } : {};
    const { applyDeps } = setup({
      createMcpServer,
      transfer: async () => ({ secrets: { providers: [], builtinKeys: [], plugins: [], mcpServers: [{ id: 'docs', url, headers: transferHeaders, token: token === 'not-requested' ? null : 'fake-token' }] }, ssh: null }),
    });
    const result = await applySetupPlan({ plan, snapshot: current, keys: new Set(['mcp:docs', 'secrets']), approvedPluginKeys: new Set(), emit: () => {} }, applyDeps);
    expect(createMcpServer).toHaveBeenCalledTimes(1);
    expect(result.handledKeys).toEqual(['mcp:docs']);
    expect(result.checklist.find((item) => item.id === 'mcp-token:docs')?.mcpCredentialsCopied === true).toBe(copied);
    expect(result.results).toContainEqual({ key: 'mcp:docs', outcome: 'failed', code: 'INTERNAL' });
    if (token === 'failed') expect(result.results).toContainEqual({ key: 'secrets', outcome: 'failed', code: 'CREDENTIAL_STORAGE_FAILED' });
  });

  it.each([{ keys: ['mcp:docs'] }, { keys: ['secrets'] }, { keys: [] }])('does not invent copy evidence for selection %j', async ({ keys }) => {
    const current = snapshot({ transfer: 1, mcpServers: [{ id: 'docs', name: 'Docs', transport: 'http', url: 'https://example.test', headers: {}, hasToken: true, credentialKinds: { bearer: true, headers: false, url: false } }] });
    const plan = buildSetupPlan(planInputs({ snapshot: current }));
    const { deps, applyDeps } = setup({ transfer: async () => ({ secrets: { providers: [], builtinKeys: [], plugins: [], mcpServers: [] }, ssh: null }) });
    const result = await applySetupPlan({ plan, snapshot: current, keys: new Set(keys), approvedPluginKeys: new Set(), emit: () => {} }, applyDeps);
    expect(deps.createMcpServer).not.toHaveBeenCalled();
    expect(result.checklist.some((item) => item.mcpCredentialsCopied)).toBe(false);
    expect(result.checklist.some((item) => item.kind === 'mcp-token')).toBe(keys.includes('mcp:docs'));
  });
});

describe('least-privilege plugin secrets, URL-credential providers, unverified SSH, and local skills', () => {
  it('never requests secrets for unchecked plugins that are not installed on this computer', async () => {
    const src = snapshot({
      transfer: 2,
      plugins: [
        plugin({ ghostId: 'checked-plugin', hasUserSecrets: true }),
        plugin({ ghostId: 'unchecked-plugin', hasUserSecrets: true }),
      ],
    });
    const plan = buildSetupPlan(
      planInputs({
        snapshot: src,
        catalog: new Map([
          ['plg_checked-plugin', { pluginId: 'plg_checked-plugin', releaseId: 'r1', version: '1.0.0', consent: null }],
          ['plg_unchecked-plugin', { pluginId: 'plg_unchecked-plugin', releaseId: 'r1', version: '1.0.0', consent: null }],
        ]),
      }),
    );
    const { deps, applyDeps } = setup({
      transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
        secrets: { providers: [], mcpServers: [], builtinKeys: [], plugins: [] },
        ssh: null,
      })),
    });
    await applySetupPlan(
      {
        plan,
        snapshot: src,
        keys: new Set(['plugin:_root:checked-plugin', 'secrets']),
        approvedPluginKeys: new Set(),
        emit: () => {},
      },
      applyDeps,
    );
    expect(vi.mocked(deps.transfer).mock.calls[0][0].secrets?.plugins).toEqual([
      { ghostId: 'checked-plugin', namespace: null },
    ]);

    vi.mocked(deps.transfer).mockClear();
    const skipped = await applySetupPlan(
      { plan, snapshot: src, keys: new Set(['secrets']), approvedPluginKeys: new Set(), emit: () => {} },
      applyDeps,
    );
    expect(deps.transfer).not.toHaveBeenCalled();
    expect(skipped.results).toEqual([{ key: 'secrets', outcome: 'skipped' }]);
  });

  it('stamps providerConnectionCopied for auth=none urlSecretsRemoved providers and sshAddedUnverified on rollback failure', async () => {
    const src = snapshot({
      transfer: 2,
      providers: [
        {
          id: 'gw',
          name: 'Gateway',
          auth: 'none',
          urlSecretsRemoved: true,
          config: { id: 'gw', name: 'Gateway', auth: { method: 'none' }, runtimes: { codex: { baseUrl: 'https://gw.example.com' } } },
        },
      ],
      sshHosts: [{ id: 'box', displayName: 'Box', hostname: '10.0.0.9', port: 22, user: 'u', hostKey: null }],
    });
    const plan = buildSetupPlan(planInputs({ snapshot: src }));
    const { applyDeps } = setup({
      transfer: async () => ({
        secrets: {
          providers: [{ id: 'gw', config: { id: 'gw', auth: { method: 'none' }, runtimes: { codex: { baseUrl: 'https://gw.example.com?key=k' } } }, keys: {} }],
          mcpServers: [],
          builtinKeys: [],
          plugins: [],
        },
        ssh: [{ host: 'box', outcome: 'added' }],
      }),
      addSshHost: async () => ({ outcome: 'failed', code: 'SSH_CONNECT_FAILED', addedUnverified: true }),
    });
    const result = await applySetupPlan(
      { plan, snapshot: src, keys: new Set(['provider:gw', 'secrets', 'ssh:box']), approvedPluginKeys: new Set(), emit: () => {} },
      applyDeps,
    );
    expect(result.checklist).toContainEqual({
      id: 'provider-connection:gw',
      kind: 'provider-connection',
      label: 'Gateway',
      ref: 'gw',
      providerConnectionCopied: true,
    });
    expect(result.checklist).toContainEqual({
      id: 'ssh-host:box',
      kind: 'ssh-host',
      label: 'Box',
      ref: 'box',
      sshAddedUnverified: true,
    });
  });

  it('transfers v2 local skills in one confirmation, syncs disabled state, calls finishSkills, and falls back failed skills to checklist', async () => {
    const src = snapshot({
      transfer: 2,
      skills: [
        { name: 'local-ok', version: null, catalogScope: null, origin: null, enabled: false },
        { name: 'local-big', version: null, catalogScope: null, origin: null, enabled: true },
      ],
    });
    const plan = buildSetupPlan(planInputs({ snapshot: src }));
    const finishSkills = vi.fn(async () => {});
    const importLocalSkill = vi.fn(async (name: string) => ({ absolutePath: `/home/new/.agents/skills/${name}` }));
    const setSkillEnabled = vi.fn(async () => {});
    const { deps, applyDeps } = setup({
      transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async ({ onCode }) => {
        onCode('654321');
        return {
          secrets: null,
          ssh: null,
          skills: [
            { name: 'local-ok', outcome: 'approved' },
            { name: 'local-big', outcome: 'approved' },
          ],
          fetchSkillArchive: async (name) => {
            if (name === 'local-big') throw new Error('SKILL_TOO_LARGE');
            return Buffer.from('PK\x03\x04zip');
          },
          finishSkills,
        };
      }),
      importLocalSkill,
      setSkillEnabled,
    });
    const codes: string[] = [];
    const result = await applySetupPlan(
      {
        plan,
        snapshot: src,
        keys: new Set(['skill:local-ok', 'skill:local-big']),
        approvedPluginKeys: new Set(),
        emit: (p) => {
          if (p.confirmCode) codes.push(p.confirmCode);
        },
      },
      applyDeps,
    );
    expect(deps.transfer).toHaveBeenCalledTimes(1);
    expect(applyDeps.installSkill).not.toHaveBeenCalled();
    expect(codes).toEqual(['654321']);
    expect(importLocalSkill).toHaveBeenCalledWith('local-ok', Buffer.from('PK\x03\x04zip'), expect.any(Function));
    expect(setSkillEnabled).toHaveBeenCalledWith('/home/new/.agents/skills/local-ok', false);
    expect(finishSkills).toHaveBeenCalledTimes(1);
    expect(result.results).toEqual([
      { key: 'skill:local-ok', outcome: 'done' },
      { key: 'skill:local-big', outcome: 'failed', code: 'SKILL_TOO_LARGE' },
    ]);
    expect(result.checklist).toEqual([
      { id: 'skill-manual:local-big', kind: 'skill-manual', label: 'local-big', ref: 'local-big' },
    ]);
  });

  it('hands the local skill importer the live account check so a switch mid-import fails the skill', async () => {
    const src = snapshot({
      transfer: 2,
      skills: [{ name: 'local-ok', version: null, catalogScope: null, origin: null, enabled: false }],
    });
    const plan = buildSetupPlan(planInputs({ snapshot: src }));
    let owner = 'owner-a';
    const setSkillEnabled = vi.fn(async () => {});
    const importLocalSkill = vi.fn<NonNullable<SetupTransferApplyDeps['importLocalSkill']>>(async (_name, _archive, assertCurrent) => {
      owner = 'owner-b';
      assertCurrent();
      return { absolutePath: '/home/new/.agents/skills/local-ok' };
    });
    const { applyDeps } = setup({
      transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
        secrets: null,
        ssh: null,
        skills: [{ name: 'local-ok', outcome: 'approved' }],
        fetchSkillArchive: async () => Buffer.from('PK\x03\x04zip'),
        finishSkills: async () => {},
      })),
      importLocalSkill,
      setSkillEnabled,
    });
    applyDeps.assertCurrent = () => {
      if (owner !== 'owner-a') throw Object.assign(new Error('account changed'), { code: 'SETUP_PLAN_EXPIRED' });
    };

    const result = await applySetupPlan(
      { plan, snapshot: src, keys: new Set(['skill:local-ok']), approvedPluginKeys: new Set(), emit: () => {} },
      applyDeps,
    );

    expect(importLocalSkill).toHaveBeenCalledTimes(1);
    expect(setSkillEnabled).not.toHaveBeenCalled();
    expect(result.results).toEqual([{ key: 'skill:local-ok', outcome: 'failed', code: 'SETUP_PLAN_EXPIRED' }]);
  });

  it('fetches local skills and releases the source grant before applying secrets or slow SSH host checks', async () => {
    const src = snapshot({
      transfer: 2,
      providers: [{ id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', runtimes: {} } }],
      sshHosts: [
        { id: 'web', displayName: 'Web', hostname: 'web.example.com', port: 22, user: 'deploy', hostKey: null },
        { id: 'db', displayName: 'DB', hostname: '10.0.0.5', port: 22, user: 'root', hostKey: null },
      ],
      skills: [{ name: 'local-ok', version: null, catalogScope: null, origin: null, enabled: true }],
    });
    const plan = buildSetupPlan(planInputs({ snapshot: src }));
    const order: string[] = [];
    const { applyDeps } = setup({
      transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
        secrets: {
          providers: [{ id: 'or', config: { id: 'or', runtimes: {} }, keys: { codex: 'sk-test-only' } }],
          mcpServers: [],
          builtinKeys: [],
          plugins: [],
        },
        ssh: [
          { host: 'web', outcome: 'added' },
          { host: 'db', outcome: 'added' },
        ],
        skills: [{ name: 'local-ok', outcome: 'approved' }],
        fetchSkillArchive: async (name) => {
          order.push(`fetch:${name}`);
          return Buffer.from('PK\x03\x04zip');
        },
        finishSkills: async () => {
          order.push('finishSkills');
        },
      })),
      importLocalSkill: async (name) => {
        order.push(`import:${name}`);
        return { absolutePath: `/home/new/.agents/skills/${name}` };
      },
      createProvider: async (config) => {
        order.push(`provider:${String(config.id)}`);
        return 'done';
      },
      addSshHost: async (host) => {
        order.push(`ssh:${host.id}`);
        return { outcome: 'done' };
      },
    });

    const result = await applySetupPlan(
      {
        plan,
        snapshot: src,
        keys: new Set(['provider:or', 'secrets', 'ssh:web', 'ssh:db', 'skill:local-ok']),
        approvedPluginKeys: new Set(),
        emit: () => {},
      },
      applyDeps,
    );

    expect(order).toEqual([
      'fetch:local-ok',
      'import:local-ok',
      'finishSkills',
      'provider:or',
      'ssh:web',
      'ssh:db',
    ]);
    expect(result.results).toEqual(
      expect.arrayContaining([
        { key: 'skill:local-ok', outcome: 'done' },
        { key: 'secrets', outcome: 'done' },
        { key: 'ssh:web', outcome: 'done' },
        { key: 'ssh:db', outcome: 'done' },
      ]),
    );
  });
});

async function runWithExecution<T>(
  dir: string,
  sourceId: string,
  work: (execution: SetupExecution) => Promise<T>,
): Promise<T> {
  const execute = await captureSetupExecution(() => dir, () => {});
  return execute(sourceId, async () => async (finish) => {
    finish?.();
  }, async (execution) => {
    const value = await work(execution);
    await execution.finishSummary(async (publishLocked) => {
      await publishLocked(() => {});
    });
    return value;
  });
}

function readLedgerEffects(dir: string) {
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'setup-migration-apply.json'), 'utf8')) as {
    current: { effects: Array<{ key: string; result: string }> };
    interrupted?: { effects: Array<{ key: string; result: string }> };
    outstanding?: Array<{ effects: Array<{ key: string; result: string }> }>;
  };
  return [
    ...raw.current.effects,
    ...(raw.interrupted?.effects ?? []),
    ...(raw.outstanding ?? []).flatMap((entry) => entry.effects),
  ];
}

describe('setup transfer ledger recovery invariants', () => {
  it('releases pre-dispatch caps failures without poisoning retry or generating SSH keys', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-caps-'));
    try {
      const src = snapshot({
        transfer: 2,
        providers: [{ id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', runtimes: {} } }],
        sshHosts: [{ id: 'web', displayName: 'Web', hostname: 'web.example.com', port: 22, user: 'deploy', hostKey: null }],
        skills: [{ name: 'local-ok', version: null, catalogScope: null, origin: null, enabled: true }],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: src }));

      let capsMode: 'timeout' | 'v1' | 'v2' = 'timeout';
      const invoke = vi.fn(async (_deviceId: string, request: { action: string }) => {
        if (request.action === 'caps') {
          if (capsMode === 'timeout') throw new Error('Request timed out');
          return { setupTransfer: capsMode === 'v1' ? 1 : 2 };
        }
        return {
          publicKey: null,
          sealed: null,
          ssh: [{ host: 'web', outcome: 'added' }],
          skills: [{ name: 'local-ok', outcome: 'approved' }],
        };
      });

      const firstDeps = setup({
        negotiateTransfer: (input) => negotiateSetupTransfer({ invoke }, { deviceId: 'dev-old', ...input }),
        transfer: (input) => requestSetupTransfer({ invoke, randomId: () => 'req-1' }, { deviceId: 'dev-old', ...input }),
      }, src);

      const first = await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['provider:or', 'secrets', 'ssh:web']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...firstDeps.applyDeps, execution },
        ),
      );
      expect(firstDeps.deps.generateSshKey).not.toHaveBeenCalled();
      expect(first.results).toEqual(
        expect.arrayContaining([
          { key: 'secrets', outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' },
          { key: 'provider:or', outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' },
          { key: 'ssh:web', outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' },
        ]),
      );
      const summaryHash = createHash('sha256').update('summary').digest('hex');
      expect(readLedgerEffects(dir).filter((entry) => entry.key !== summaryHash)).toEqual([]);

      capsMode = 'v1';
      const v1OnlyDeps = setup({
        transfer: (input) => requestSetupTransfer({ invoke, randomId: () => 'req-2' }, { deviceId: 'dev-old', ...input }),
      }, src);
      const outdated = await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['skill:local-ok']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...v1OnlyDeps.applyDeps, execution },
        ),
      );
      expect(outdated.results).toEqual([{ key: 'skill:local-ok', outcome: 'failed', code: 'SETUP_SOURCE_OUTDATED' }]);
      expect(readLedgerEffects(dir).filter((entry) => entry.key !== summaryHash)).toEqual([]);

      capsMode = 'v2';
      const retryDeps = setup({
        negotiateTransfer: (input) => negotiateSetupTransfer({ invoke }, { deviceId: 'dev-old', ...input }),
        transfer: async () => ({
          secrets: {
            providers: [{ id: 'or', config: { id: 'or', runtimes: {} }, keys: { codex: 'sk-test' } }],
            mcpServers: [],
            builtinKeys: [],
            plugins: [],
          },
          ssh: [{ host: 'web', outcome: 'added' }],
        }),
      }, src);
      const retried = await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['provider:or', 'secrets', 'ssh:web']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...retryDeps.applyDeps, execution },
        ),
      );
      expect(retried.results).toEqual(
        expect.arrayContaining([
          { key: 'secrets', outcome: 'done' },
          { key: 'provider:or', outcome: 'done' },
          { key: 'ssh:web', outcome: 'done' },
        ]),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('scopes secret transfer receipts per resource so an unknown provider A never blocks provider B or drops credentials', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-per-secret-'));
    try {
      const src = snapshot({
        transfer: 2,
        providers: [
          { id: 'a', name: 'Provider A', auth: 'apiKey', config: { id: 'a', runtimes: {} } },
          { id: 'b', name: 'Provider B', auth: 'apiKey', config: { id: 'b', runtimes: {} } },
        ],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: src }));

      const firstDeps = setup({
        transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => {
          throw new Error('SETUP_SOURCE_UNAVAILABLE');
        }),
      }, src);
      const first = await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['provider:a', 'secrets']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...firstDeps.applyDeps, execution },
        ),
      );
      expect(first.results).toEqual(
        expect.arrayContaining([
          { key: 'secrets', outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' },
          { key: 'provider:a', outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' },
        ]),
      );

      const retryATransfer = vi.fn<SetupTransferApplyDeps['transfer']>();
      const retryADeps = setup({ transfer: retryATransfer }, src);
      const retryA = await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['provider:a', 'secrets']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...retryADeps.applyDeps, execution },
        ),
      );
      expect(retryATransfer).not.toHaveBeenCalled();
      expect(retryA.handledKeys).toEqual(['provider:a']);
      expect(retryA.results).toEqual(
        expect.arrayContaining([
          { key: 'provider:a', outcome: 'failed', code: 'PRECONDITION_FAILED' },
          { key: 'secrets', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        ]),
      );

      const retryBothTransfer = vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
        secrets: {
          providers: [{ id: 'b', config: { id: 'b', runtimes: {} }, keys: { codex: 'sk-b' } }],
          mcpServers: [],
          builtinKeys: [],
          plugins: [],
        },
        ssh: null,
      }));
      const retryBothDeps = setup({ transfer: retryBothTransfer }, src);
      const retryBoth = await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['provider:a', 'provider:b', 'secrets']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...retryBothDeps.applyDeps, execution },
        ),
      );
      expect(retryBothTransfer).toHaveBeenCalledTimes(1);
      expect(retryBothTransfer.mock.calls[0][0].secrets?.providers).toEqual(['b']);
      expect(retryBothDeps.writes).toEqual(['provider:b:codex']);
      expect(retryBoth.handledKeys).toEqual(['provider:a', 'provider:b']);
      expect(retryBoth.results).toEqual(
        expect.arrayContaining([
          { key: 'provider:a', outcome: 'failed', code: 'PRECONDITION_FAILED' },
          { key: 'provider:b', outcome: 'done' },
          { key: 'secrets', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        ]),
      );

      const retryBOnlyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-b-only-'));
      try {
        await runWithExecution(retryBOnlyDir, 'dev-old', (execution) =>
          applySetupPlan(
            {
              plan,
              snapshot: src,
              keys: new Set(['provider:a', 'secrets']),
              approvedPluginKeys: new Set(),
              emit: () => {},
            },
            { ...firstDeps.applyDeps, execution },
          ),
        );
        const retryBTransfer = vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
          secrets: {
            providers: [{ id: 'b', config: { id: 'b', runtimes: {} }, keys: { codex: 'sk-b' } }],
            mcpServers: [],
            builtinKeys: [],
            plugins: [],
          },
          ssh: null,
        }));
        const retryBDeps = setup({ transfer: retryBTransfer }, src);
        const retryB = await runWithExecution(retryBOnlyDir, 'dev-old', (execution) =>
          applySetupPlan(
            {
              plan,
              snapshot: src,
              keys: new Set(['provider:b', 'secrets']),
              approvedPluginKeys: new Set(),
              emit: () => {},
            },
            { ...retryBDeps.applyDeps, execution },
          ),
        );
        expect(retryBTransfer).toHaveBeenCalledTimes(1);
        expect(retryBTransfer.mock.calls[0][0].secrets?.providers).toEqual(['b']);
        expect(retryBDeps.writes).toEqual(['provider:b:codex']);
        expect(retryB.handledKeys).toEqual(['provider:b']);
        expect(retryB.results).toEqual(
          expect.arrayContaining([
            { key: 'provider:b', outcome: 'done' },
            { key: 'secrets', outcome: 'done' },
          ]),
        );
      } finally {
        fs.rmSync(retryBOnlyDir, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('isolates pending builtin and plugin secret receipts from unrelated providers and from plugin install reconciliation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-unkeyed-secret-'));
    try {
      const src = snapshot({
        transfer: 2,
        providers: [{ id: 'b', name: 'Provider B', auth: 'apiKey', config: { id: 'b', runtimes: {} } }],
        plugins: [plugin({ ghostId: 'gmail', version: '1.0.0', hasUserSecrets: true })],
        hints: { builtinKeys: ['brave'], imChannels: [], sshHostCount: 0 },
      });
      const plan = buildSetupPlan(
        planInputs({
          snapshot: src,
          ghosts: [{ ghostId: 'gmail', namespace: null, instanceKey: '_root__gmail', enabled: true, builtin: false }],
        }),
      );

      const firstDeps = setup({
        transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => {
          throw new Error('SETUP_SOURCE_UNAVAILABLE');
        }),
        hasBuiltinKey: () => false,
      }, src);
      await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['secrets']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...firstDeps.applyDeps, execution },
        ),
      );

      const secondTransfer = vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
        secrets: {
          providers: [{ id: 'b', config: { id: 'b', runtimes: {} }, keys: { codex: 'sk-b' } }],
          mcpServers: [],
          builtinKeys: [{ id: 'brave', value: 'BSA-unsolicited' }],
          plugins: [{ ghostId: 'gmail', namespace: null, secrets: { api_key: 'unsolicited' } }],
        },
        ssh: null,
      }));
      const secondDeps = setup({
        transfer: secondTransfer,
        hasBuiltinKey: () => false,
      }, src);
      secondDeps.applyDeps.findGhost = () => ({
        instanceKey: '_root__gmail',
        pluginId: 'plg_gmail',
        version: '1.0.0',
        enabled: true,
        approval: 'approved:1',
      });

      const second = await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['provider:b', 'secrets']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...secondDeps.applyDeps, execution },
        ),
      );

      expect(secondTransfer).toHaveBeenCalledTimes(1);
      expect(secondTransfer.mock.calls[0][0].secrets).toEqual({
        providers: ['b'],
        mcpServers: [],
        builtinKeys: [],
        plugins: [],
      });
      expect(secondDeps.writes).toEqual(['provider:b:codex']);
      expect(second.handledKeys).toEqual(['provider:b']);
      expect(second.results).toEqual(
        expect.arrayContaining([
          { key: 'provider:b', outcome: 'done' },
          { key: 'secrets', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        ]),
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fails closed on legacy transfer|secrets receipts for credential-bearing items without blocking credential-less providers', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-legacy-secrets-'));
    try {
      const hash = (value: string) => createHash('sha256').update(value).digest('hex');
      fs.writeFileSync(
        path.join(dir, 'setup-migration-apply.json'),
        JSON.stringify({
          current: {
            run: randomUUID(),
            source: hash('dev-old'),
            effects: [{ key: hash('transfer|secrets'), result: 'unknown' }],
            settled: true,
          },
        }),
      );
      const src = snapshot({
        transfer: 2,
        providers: [
          { id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', runtimes: {} } },
          { id: 'local', name: 'Local', auth: 'none', config: { id: 'local', runtimes: {} } },
        ],
        mcpServers: [
          { id: 'docs', name: 'Docs', transport: 'http', url: 'https://example.test/mcp', headers: {}, hasToken: true },
        ],
      });
      const plan = buildSetupPlan(planInputs({ snapshot: src }));
      const transferFn = vi.fn<SetupTransferApplyDeps['transfer']>();
      const deps = setup({ transfer: transferFn }, src);
      const result = await runWithExecution(dir, 'dev-old', (execution) =>
        applySetupPlan(
          {
            plan,
            snapshot: src,
            keys: new Set(['provider:or', 'provider:local', 'mcp:docs', 'secrets']),
            approvedPluginKeys: new Set(),
            emit: () => {},
          },
          { ...deps.applyDeps, execution },
        ),
      );

      expect(transferFn).not.toHaveBeenCalled();
      expect(result.handledKeys).toEqual(['provider:or', 'mcp:docs']);
      expect(result.results).toEqual(
        expect.arrayContaining([
          { key: 'secrets', outcome: 'failed', code: 'PRECONDITION_FAILED' },
          { key: 'provider:or', outcome: 'failed', code: 'PRECONDITION_FAILED' },
          { key: 'mcp:docs', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        ]),
      );
      expect(result.results.some((entry) => entry.key === 'provider:local')).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
