import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { DeviceLinkError, SETUP_TRANSFER_SKILLS_VERSION } from '@cindy/device-link';

import { SETUP_MIGRATION_SECRETS_KEY } from '../../../shared/setupMigration.js';
import type { SetupTransferApplyDeps } from '../transferApply.js';
import { applySetupPlan, type SetupApplyDeps } from '../apply.js';
import { buildSetupPlan } from '../plan.js';
import { captureSetupExecution } from '../setupExecutionCore.js';
import { negotiateSetupTransfer, requestSetupTransfer } from '../transfer.js';
import { installFacts, planInputs, plugin, snapshot } from './fixtures.js';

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

  it('releases caps probe failures without generating an SSH key or locking transfer receipts so retry succeeds', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-caps-retry-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    let capsFail = true;
    const invoke = vi.fn(async (_deviceId: string, request: { action: string }) => {
      if (request.action === 'caps') {
        if (capsFail) throw new DeviceLinkError('NOT_CONNECTED', 'source sleeping');
        return { setupTransfer: SETUP_TRANSFER_SKILLS_VERSION };
      }
      return {
        publicKey: null,
        sealed: null,
        ssh: [{ host: 'web', outcome: 'added' as const }],
      };
    });
    const generateSshKey = vi.fn(async () => ({ privateKeyPath: '/home/new/.ssh/cindy', publicKey: 'ssh-ed25519 AAAA new' }));
    const runAttempt = async () => {
      const execute = await captureSetupExecution(() => dir, () => {});
      const { plan, applyDeps } = setup({
        negotiateTransfer: (input) => negotiateSetupTransfer({ invoke }, { deviceId: 'dev-old', ...input }),
        transfer: (input) =>
          requestSetupTransfer({ invoke, randomId: () => 'req-caps-retry' }, { deviceId: 'dev-old', ...input }),
        generateSshKey,
      });
      return execute(plan.source.deviceId, async () => async (publish) => publish?.(), async (execution) => {
        applyDeps.execution = execution;
        const result = await applySetupPlan(
          { plan, snapshot: source, keys: new Set(['ssh:web']), approvedPluginKeys: new Set(), emit: () => {} },
          applyDeps,
        );
        await execution.finishSummary((publish) => publish(() => {}));
        return result;
      });
    };

    const first = await runAttempt();
    expect(first.results).toEqual([{ key: 'ssh:web', outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' }]);
    expect(generateSshKey).not.toHaveBeenCalled();

    capsFail = false;
    const second = await runAttempt();
    expect(generateSshKey).toHaveBeenCalledTimes(1);
    expect(second.results).toEqual([{ key: 'ssh:web', outcome: 'done' }]);
  });

  it('does not lock undispatched local skills when negotiating against a v1 source alongside secrets', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-v1-local-skill-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const src = snapshot({
      transfer: 2,
      providers: [{ id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', runtimes: {} } }],
      skills: [{ name: 'local-only', version: null, catalogScope: null, origin: null, enabled: true }],
    });
    const plan = buildSetupPlan(planInputs({ snapshot: src }));
    const execute = await captureSetupExecution(() => dir, () => {});
    const result = await execute(plan.source.deviceId, async () => async (publish) => publish?.(), async (execution) => {
      const { applyDeps } = setup(
        {
          negotiateTransfer: async () => ({
            capsVersion: 1,
            sendSkills: null,
          }),
          transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => {
            throw new Error('SETUP_SOURCE_UNAVAILABLE');
          }),
        },
        src,
      );
      applyDeps.execution = execution;
      const applied = await applySetupPlan(
        {
          plan,
          snapshot: src,
          keys: new Set(['provider:or', SETUP_MIGRATION_SECRETS_KEY, 'skill:local-only']),
          approvedPluginKeys: new Set(),
          emit: () => {},
        },
        applyDeps,
      );
      await execution.finishSummary((publish) => publish(() => {}));
      return applied;
    });
    const inspect = await captureSetupExecution(() => dir, () => {});
    await inspect(plan.source.deviceId, async () => async (publish) => publish?.(), async (execution) => {
      expect(execution.pending('provider:or')).toBe(true);
      expect(execution.pending('skill:local-only')).toBe(false);
      await execution.finishSummary((publish) => publish(() => {}));
    });
    expect(result.results).toEqual(
      expect.arrayContaining([
        { key: 'provider:or', outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' },
        { key: 'skill:local-only', outcome: 'failed', code: 'SETUP_SOURCE_OUTDATED' },
      ]),
    );
  });

  it('tracks secret transfer receipts per resource so an unknown failure does not block unrelated secrets added later', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-secret-granularity-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const src = snapshot({
      transfer: 2,
      providers: [{ id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', runtimes: {} } }],
      hints: { builtinKeys: ['brave', 'tavily'], imChannels: [], sshHostCount: 0 },
    });

    const executeFirst = await captureSetupExecution(() => dir, () => {});
    const firstPlan = buildSetupPlan(planInputs({ snapshot: src, builtinKeys: new Set(['tavily']) }));
    const first = await executeFirst(firstPlan.source.deviceId, async () => async (publish) => publish?.(), async (execution) => {
      const { applyDeps } = setup(
        {
          hasBuiltinKey: (id) => id === 'tavily',
          transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => {
            throw new Error('SETUP_SOURCE_UNAVAILABLE');
          }),
        },
        src,
      );
      applyDeps.execution = execution;
      const applied = await applySetupPlan(
        { plan: firstPlan, snapshot: src, keys: new Set(['provider:or', SETUP_MIGRATION_SECRETS_KEY]), approvedPluginKeys: new Set(), emit: () => {} },
        applyDeps,
      );
      await execution.finishSummary((publish) => publish(() => {}));
      return applied;
    });
    expect(first.results).toEqual(
      expect.arrayContaining([
        { key: 'provider:or', outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' },
        { key: SETUP_MIGRATION_SECRETS_KEY, outcome: 'failed', code: 'SETUP_SOURCE_UNAVAILABLE' },
      ]),
    );

    const storeBuiltinKey = vi.fn(() => true);
    const secondTransfer = vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
      secrets: {
        providers: [],
        mcpServers: [],
        builtinKeys: [{ id: 'tavily', value: 'tvly-new' }],
        plugins: [],
      },
      ssh: null,
    }));
    const executeSecond = await captureSetupExecution(() => dir, () => {});
    const secondPlan = buildSetupPlan(planInputs({ snapshot: src, builtinKeys: new Set() }));
    const second = await executeSecond(secondPlan.source.deviceId, async () => async (publish) => publish?.(), async (execution) => {
      const { applyDeps } = setup(
        {
          hasBuiltinKey: () => false,
          storeBuiltinKey,
          transfer: secondTransfer,
        },
        src,
      );
      applyDeps.execution = execution;
      const applied = await applySetupPlan(
        { plan: secondPlan, snapshot: src, keys: new Set(['provider:or', SETUP_MIGRATION_SECRETS_KEY]), approvedPluginKeys: new Set(), emit: () => {} },
        applyDeps,
      );
      await execution.finishSummary((publish) => publish(() => {}));
      return applied;
    });
    expect(secondTransfer).toHaveBeenCalledTimes(1);
    expect(secondTransfer.mock.calls[0][0].secrets).toEqual({
      providers: [],
      mcpServers: [],
      builtinKeys: ['tavily'],
      plugins: [],
    });
    expect(storeBuiltinKey).toHaveBeenCalledWith('tavily', 'tvly-new');
    expect(second.results).toEqual(
      expect.arrayContaining([
        { key: 'provider:or', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        { key: SETUP_MIGRATION_SECRETS_KEY, outcome: 'failed', code: 'PRECONDITION_FAILED' },
      ]),
    );
  });

  it('fails closed on secret-bearing providers and MCP servers when a legacy coarse transfer|secrets receipt is pending', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-legacy-secrets-receipt-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const src = snapshot({
      transfer: 2,
      providers: [{ id: 'or', name: 'OpenRouter', auth: 'apiKey', config: { id: 'or', runtimes: {} } }],
      mcpServers: [{ id: 'docs', name: 'Docs', transport: 'http', url: 'https://docs.example.com/mcp', headers: {}, hasToken: true }],
    });
    const legacyPlan = buildSetupPlan(planInputs({ snapshot: src }));
    const seed = await captureSetupExecution(() => dir, () => {});
    await seed(legacyPlan.source.deviceId, async () => async (publish) => publish?.(), async (execution) => {
      await expect(
        execution.step('transfer', [SETUP_MIGRATION_SECRETS_KEY], async () => {
          throw new Error('SETUP_SOURCE_UNAVAILABLE');
        }),
      ).rejects.toThrow('SETUP_SOURCE_UNAVAILABLE');
      await execution.finishSummary((publish) => publish(() => {}));
    });

    const transfer = vi.fn<SetupTransferApplyDeps['transfer']>();
    const createProvider = vi.fn<SetupTransferApplyDeps['createProvider']>(async () => 'done');
    const createMcpServer = vi.fn<SetupTransferApplyDeps['createMcpServer']>();
    const retry = await captureSetupExecution(() => dir, () => {});
    const result = await retry(legacyPlan.source.deviceId, async () => async (publish) => publish?.(), async (execution) => {
      const { applyDeps } = setup({ transfer, createProvider, createMcpServer }, src);
      applyDeps.execution = execution;
      const applied = await applySetupPlan(
        {
          plan: legacyPlan,
          snapshot: src,
          keys: new Set(['provider:or', 'mcp:docs', SETUP_MIGRATION_SECRETS_KEY]),
          approvedPluginKeys: new Set(),
          emit: () => {},
        },
        applyDeps,
      );
      await execution.finishSummary((publish) => publish(() => {}));
      return applied;
    });
    expect(transfer).not.toHaveBeenCalled();
    expect(createProvider).not.toHaveBeenCalled();
    expect(createMcpServer).not.toHaveBeenCalled();
    expect(result.results).toEqual(
      expect.arrayContaining([
        { key: 'provider:or', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        { key: 'mcp:docs', outcome: 'failed', code: 'PRECONDITION_FAILED' },
        { key: SETUP_MIGRATION_SECRETS_KEY, outcome: 'failed', code: 'PRECONDITION_FAILED' },
      ]),
    );
  });

  it('skips storing plugin secrets when the target plugin install fails or does not match the verified installation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-setup-plugin-secrets-guard-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const src = snapshot({
      transfer: 2,
      plugins: [plugin({ ghostId: 'gmail', setupReady: true, hasUserSecrets: true })],
    });
    const plan = buildSetupPlan(
      planInputs({
        snapshot: src,
        catalog: new Map([
          ['plg_gmail', { pluginId: 'plg_gmail', releaseId: 'r', version: '1.0.0', consent: installFacts('gmail') }],
        ]),
      }),
    );
    const storePluginSecrets = vi.fn(() => 1);
    const execute = await captureSetupExecution(() => dir, () => {});
    const result = await execute(plan.source.deviceId, async () => async (publish) => publish?.(), async (execution) => {
      const { applyDeps } = setup(
        {
          transfer: vi.fn<SetupTransferApplyDeps['transfer']>(async () => ({
            secrets: {
              providers: [],
              mcpServers: [],
              builtinKeys: [],
              plugins: [{ ghostId: 'gmail', namespace: null, secrets: { api_key: 'k-test' } }],
            },
            ssh: null,
          })),
          storePluginSecrets,
        },
        src,
      );
      applyDeps.execution = execution;
      applyDeps.pluginDetail = vi.fn(async () => {
        throw Object.assign(new Error('plugin offline'), { code: 'PLUGIN_INSTALL_FAILED' });
      });
      const applied = await applySetupPlan(
        {
          plan,
          snapshot: src,
          keys: new Set(['plugin:_root:gmail', SETUP_MIGRATION_SECRETS_KEY]),
          approvedPluginKeys: new Set(['plugin:_root:gmail']),
          emit: () => {},
        },
        applyDeps,
      );
      await execution.finishSummary((publish) => publish(() => {}));
      return applied;
    });
    expect(storePluginSecrets).not.toHaveBeenCalled();
    expect(result.results).toEqual(
      expect.arrayContaining([
        { key: 'plugin:_root:gmail', outcome: 'failed', code: 'PLUGIN_INSTALL_FAILED' },
        { key: SETUP_MIGRATION_SECRETS_KEY, outcome: 'failed', code: 'CREDENTIAL_STORAGE_FAILED' },
      ]),
    );
  });
});
