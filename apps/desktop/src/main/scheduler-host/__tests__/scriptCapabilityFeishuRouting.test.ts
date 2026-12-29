import { describe, expect, it } from 'vitest';

import type { Schedule } from '@cindy/maker-scheduler';
import { LEGACY_FEISHU_PLUGIN_ID, PUBLIC_FEISHU_PLUGIN_ID } from '@cindy/maker-shared/feishu-plugin';

import type { GhostToolCallResult, InstalledGhost } from '../../../shared/ghost.js';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity.js';
import type { GhostFirstPartyFactsIdentity } from '../../cindy-brain/ghostFirstPartyFacts.js';
import {
  OTHER_ORG_ACCOUNT,
  OTHER_SHA256,
  PERSONAL_ACCOUNT,
  XD_ACCOUNT,
  localInstall,
  organizationMarketInstall,
  publicFeishuInstall,
  publicMarketInstall,
  scriptGhostTrustHarness,
  xdFeishuInstall,
  type ScriptGhostInstallFixture,
} from '../../cindy-brain/__tests__/scriptGhostTrustFixture.js';
import { SchedulerScriptCapabilityBroker, type SchedulerScriptRuntime } from '../script-capability-broker';
import type { ScriptGhostResolverRuntime } from '../script-capability-ghosts';
import { resolveScriptCapabilityStatuses, type ScriptCapabilityStatus } from '../script-capability-status';

const PUBLIC_KEY = '_root__' + PUBLIC_FEISHU_PLUGIN_ID;
const XD_KEY = '_ns__xd__' + LEGACY_FEISHU_PLUGIN_ID;
const SCHEDULE = { id: 'schedule-1', name: 'feishu digest', workingDir: '' } as Schedule;

interface DispatchedCall {
  ghostId: string;
  tool: string;
  args: Record<string, unknown>;
  callId: string;
}

type Outcome =
  | { kind: 'served'; by: string; result: unknown }
  | { kind: 'failed'; code: string };

async function run(
  runtime: ScriptGhostResolverRuntime,
  ghosts: readonly InstalledGhost[],
  options: {
    method?: string;
    params?: Record<string, unknown>;
    pluginFailure?: Extract<GhostToolCallResult, { ok: false }>;
  } = {},
) {
  const dispatched: DispatchedCall[] = [];
  const registered: string[] = [];
  const finalized: string[] = [];
  const broker = new SchedulerScriptCapabilityBroker({}, {
    ...runtime,
    getGhostCardService: () => ({
      registerCall: (_callId: string, info: { ghostId: string }) => { registered.push(info.ghostId); },
      finalizeCall: (callId: string) => { finalized.push(callId); },
    }),
    getGhostPipeDispatcher: () => ({
      callGhostTool: async (call: DispatchedCall): Promise<GhostToolCallResult> => {
        dispatched.push(call);
        const target = ghosts.find((ghost) => installedGhostStoragePart(ghost) === call.ghostId);
        if (!target) return { ok: false, errorCode: 'GHOST_NOT_FOUND', message: 'missing' };
        if (!target.enabled) return { ok: false, errorCode: 'GHOST_ASLEEP', message: 'asleep' };
        return options.pluginFailure ?? { ok: true, result: { data: { servedBy: call.ghostId } } };
      },
    }),
    tryGetOrcaCollabService: () => null,
    getSessionRowSnapshotStrict: async () => null,
    restoreArchivedSessionForSend: async () => {},
  } as unknown as SchedulerScriptRuntime);
  const granted = new Set(['feishu.read', 'jira.read'] as const);
  let outcome: Outcome;
  try {
    const result = await broker.call(
      { method: options.method ?? 'feishu.recent_chats', params: options.params ?? {} },
      granted,
      { schedule: SCHEDULE, runId: 'run-1' },
    );
    outcome = { kind: 'served', by: dispatched.at(-1)?.ghostId ?? '', result };
  } catch (error) {
    outcome = { kind: 'failed', code: (error as { code?: string }).code ?? 'UNKNOWN' };
  }
  const statuses = resolveScriptCapabilityStatuses(runtime);
  const status = (capability: ScriptCapabilityStatus['capability']) =>
    statuses.find((entry) => entry.capability === capability);
  return { outcome, dispatched, registered, finalized, feishuStatus: status('feishu.read'), jiraStatus: status('jira.read') };
}

function scenario(
  installs: readonly ScriptGhostInstallFixture[],
  account: GhostFirstPartyFactsIdentity = XD_ACCOUNT,
  options: Parameters<typeof run>[2] = {},
) {
  const harness = scriptGhostTrustHarness(installs, account);
  return run(harness, installs.map((entry) => entry.ghost), options).then((result) => ({ ...result, harness }));
}

const ACCOUNTS: ReadonlyArray<[string, GhostFirstPartyFactsIdentity]> = [
  ['an XD organization account', XD_ACCOUNT],
  ['another organization account', OTHER_ORG_ACCOUNT],
  ['a personal account', PERSONAL_ACCOUNT],
];

const UNTRUSTED_FEISHU_INSTALLS: ReadonlyArray<[string, () => ScriptGhostInstallFixture]> = [
  ['a local or development install', () => localInstall(PUBLIC_FEISHU_PLUGIN_ID)],
  ['a sideloaded package replacing the market release', () => publicFeishuInstall({
    approvedPackageSha256: OTHER_SHA256,
  })],
  ['a market record for a different release', () => publicFeishuInstall({ marketRecord: { sha256: OTHER_SHA256 } })],
  ['a package without approved install evidence', () => publicFeishuInstall({ approvedPackageSha256: null })],
  ['a root install without any market record', () => publicFeishuInstall({ marketRecord: null })],
  ['a custom market install', () => publicFeishuInstall({ marketRecord: { source: 'git-market' } })],
  ['an install forged by an agent', () => publicFeishuInstall({ installOrigin: 'agent-forge' })],
  ['another organization namespace install', () => organizationMarketInstall(
    PUBLIC_FEISHU_PLUGIN_ID, { organizationId: 'org-acme', namespace: 'acme' },
  )],
  ['an XD organization namespace install', () => organizationMarketInstall(
    PUBLIC_FEISHU_PLUGIN_ID, { organizationId: 'org-xd', namespace: 'xd' },
  )],
  ['an unconfirmed namespace', () => publicFeishuInstall({ ghost: { namespaceState: 'unconfirmed' } })],
  ['an invalid receipt', () => publicFeishuInstall({ ghost: { approval: { state: 'invalid' } } })],
];

describe('feishu.read script target routing', () => {
  it('keeps a trusted xd-feishu install working with the same dispatch contract', async () => {
    const result = await scenario([xdFeishuInstall()]);
    expect(result.outcome).toEqual({ kind: 'served', by: XD_KEY, result: { servedBy: XD_KEY } });
    expect(result.dispatched).toEqual([{
      ghostId: XD_KEY,
      tool: 'call_tool',
      args: { name: 'im_list_chats', args: { sort_type: 'ByActiveTimeDesc', page_size: 20 } },
      callId: expect.any(String),
      usageSource: 'automatic',
    }]);
    expect(result.registered).toEqual([XD_KEY]);
    expect(result.finalized).toEqual([result.dispatched[0]!.callId]);
    expect(result.harness.accountProbes()).toEqual([]);
    expect(result.feishuStatus).toEqual({ capability: 'feishu.read', state: 'ok' });
  });

  it.each([
    ['a root install that reuses the xd-feishu id', () => publicMarketInstall(LEGACY_FEISHU_PLUGIN_ID), XD_ACCOUNT],
    ['an xd-feishu release that differs from the approved package', () => xdFeishuInstall({
      approvedPackageSha256: OTHER_SHA256,
    }), XD_ACCOUNT],
    ['an xd-feishu install seen from another organization', () => xdFeishuInstall(), OTHER_ORG_ACCOUNT],
    ['an xd-feishu install seen from a personal account', () => xdFeishuInstall(), PERSONAL_ACCOUNT],
    ['an unconfirmed xd-feishu namespace', () => xdFeishuInstall({
      ghost: { namespaceState: 'unconfirmed' },
    }), XD_ACCOUNT],
  ] as const)('keeps rejecting %s', async (_label, build, account) => {
    const result = await scenario([build()], account);
    expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_NOT_FOUND' });
    expect(result.registered).toEqual([]);
    expect(result.dispatched).toEqual([]);
    expect(result.feishuStatus).toEqual({
      capability: 'feishu.read', state: 'ghost-missing', ghostName: PUBLIC_FEISHU_PLUGIN_ID,
    });
  });

  it.each(ACCOUNTS)('serves the trusted public feishu install for %s', async (_label, account) => {
    const result = await scenario([publicFeishuInstall()], account);
    expect(result.outcome).toEqual({ kind: 'served', by: PUBLIC_KEY, result: { servedBy: PUBLIC_KEY } });
    expect(result.registered).toEqual([PUBLIC_KEY]);
    expect(result.feishuStatus).toEqual({ capability: 'feishu.read', state: 'ok' });
  });

  it('forwards recent message reads to the public install with the same operation contract', async () => {
    const result = await scenario([publicFeishuInstall()], PERSONAL_ACCOUNT, {
      method: 'feishu.recent_messages',
      params: { chat_id: 'oc_1', count: 5, start_time: 1710000000 },
    });
    expect(result.dispatched).toEqual([{
      ghostId: PUBLIC_KEY,
      tool: 'call_tool',
      args: { name: 'im_read_messages', args: { container_id: 'oc_1', page_size: 5, start_time: '1710000000' } },
      callId: expect.any(String),
      usageSource: 'automatic',
    }]);
  });

  describe.each(ACCOUNTS)('for %s', (_label, account) => {
    it.each(UNTRUSTED_FEISHU_INSTALLS)('rejects %s like an unknown plugin', async (_origin, build) => {
      const unknown = await scenario([], account);
      const result = await scenario([build()], account);
      expect(result.outcome).toEqual(unknown.outcome);
      expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_NOT_FOUND' });
      expect(result.registered).toEqual([]);
      expect(result.dispatched).toEqual([]);
      expect(result.feishuStatus).toEqual(unknown.feishuStatus);
      expect(result.feishuStatus).toEqual({
        capability: 'feishu.read', state: 'ghost-missing', ghostName: PUBLIC_FEISHU_PLUGIN_ID,
      });
    });

    it('rejects another public plugin that exposes the same operation names', async () => {
      const result = await scenario([publicMarketInstall('feishu-tools')], account);
      expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_NOT_FOUND' });
      expect(result.dispatched).toEqual([]);
      expect(result.feishuStatus?.state).toBe('ghost-missing');
    });
  });

  it('rejects a disabled public install like an unknown plugin and reports it as asleep', async () => {
    const result = await scenario([publicFeishuInstall({ ghost: { enabled: false } })], PERSONAL_ACCOUNT);
    expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_NOT_FOUND' });
    expect(result.registered).toEqual([]);
    expect(result.dispatched).toEqual([]);
    expect(result.feishuStatus).toEqual({
      capability: 'feishu.read', state: 'ghost-asleep', ghostName: 'Public ' + PUBLIC_FEISHU_PLUGIN_ID,
    });
  });

  it('keeps reporting a disabled xd-feishu install through the dispatcher', async () => {
    const result = await scenario([xdFeishuInstall({ ghost: { enabled: false } })]);
    expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_ASLEEP' });
    expect(result.dispatched.map((call) => call.ghostId)).toEqual([XD_KEY]);
    expect(result.feishuStatus).toEqual({
      capability: 'feishu.read', state: 'ghost-asleep', ghostName: 'Organization ' + LEGACY_FEISHU_PLUGIN_ID,
    });
  });

  it('fails with the unknown plugin error when neither plugin is installed', async () => {
    const result = await scenario([]);
    expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_NOT_FOUND' });
    expect(result.registered).toEqual([]);
    expect(result.feishuStatus).toEqual({
      capability: 'feishu.read', state: 'ghost-missing', ghostName: PUBLIC_FEISHU_PLUGIN_ID,
    });
  });

  describe('when both plugins are installed', () => {
    it.each([
      ['both accounts are connected', true, true, PUBLIC_KEY],
      ['only the xd-feishu account is connected', false, true, XD_KEY],
      ['only the feishu account is connected', true, false, PUBLIC_KEY],
      ['neither account is connected', false, false, PUBLIC_KEY],
    ] as const)('routes to the expected plugin when %s', async (_label, publicConnected, xdConnected, expected) => {
      const result = await scenario([
        xdFeishuInstall({ accountConnected: xdConnected }),
        publicFeishuInstall({ accountConnected: publicConnected }),
      ]);
      expect(result.outcome).toMatchObject({ kind: 'served', by: expected });
      expect(result.dispatched.map((call) => call.ghostId)).toEqual([expected]);
      expect(result.feishuStatus).toEqual({ capability: 'feishu.read', state: 'ok' });
    });

    it('uses xd-feishu while the public install is disabled', async () => {
      const result = await scenario([publicFeishuInstall({ ghost: { enabled: false } }), xdFeishuInstall()]);
      expect(result.outcome).toMatchObject({ kind: 'served', by: XD_KEY });
      expect(result.feishuStatus).toEqual({ capability: 'feishu.read', state: 'ok' });
    });

    it('uses the public install while xd-feishu is disabled even if only xd-feishu is connected', async () => {
      const result = await scenario([
        publicFeishuInstall({ accountConnected: false }),
        xdFeishuInstall({ ghost: { enabled: false } }),
      ]);
      expect(result.outcome).toMatchObject({ kind: 'served', by: PUBLIC_KEY });
      expect(result.harness.accountProbes()).toEqual([]);
    });

    it('uses xd-feishu when the plugin carrying the feishu id is untrusted', async () => {
      const result = await scenario([localInstall(PUBLIC_FEISHU_PLUGIN_ID), xdFeishuInstall()]);
      expect(result.outcome).toMatchObject({ kind: 'served', by: XD_KEY });
      expect(result.dispatched.map((call) => call.ghostId)).toEqual([XD_KEY]);
    });

    it('uses the public install when the xd-feishu install is untrusted', async () => {
      const result = await scenario([
        publicFeishuInstall({ accountConnected: false }),
        xdFeishuInstall({ approvedPackageSha256: OTHER_SHA256 }),
      ]);
      expect(result.outcome).toMatchObject({ kind: 'served', by: PUBLIC_KEY });
    });

    it('returns a plugin failure without retrying the other plugin', async () => {
      const result = await scenario([publicFeishuInstall(), xdFeishuInstall()], XD_ACCOUNT, {
        pluginFailure: { ok: false, errorCode: 'PLUGIN_TOOL_ERROR', message: 'account is not connected' },
      });
      expect(result.outcome).toEqual({ kind: 'failed', code: 'PLUGIN_TOOL_ERROR' });
      expect(result.dispatched.map((call) => call.ghostId)).toEqual([PUBLIC_KEY]);
    });

    it('keeps the xd-feishu dispatcher error and names the public plugin when both are disabled', async () => {
      const result = await scenario([
        publicFeishuInstall({ ghost: { enabled: false } }),
        xdFeishuInstall({ ghost: { enabled: false } }),
      ]);
      expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_ASLEEP' });
      expect(result.dispatched.map((call) => call.ghostId)).toEqual([XD_KEY]);
      expect(result.feishuStatus).toEqual({
        capability: 'feishu.read', state: 'ghost-asleep', ghostName: 'Public ' + PUBLIC_FEISHU_PLUGIN_ID,
      });
    });
  });

  it('rechecks the identity of whatever the trusted lookups return', async () => {
    const feishu = publicFeishuInstall();
    const impostors: InstalledGhost[] = [
      publicMarketInstall('feishu-tools').ghost,
      localInstall(PUBLIC_FEISHU_PLUGIN_ID).ghost,
      organizationMarketInstall(PUBLIC_FEISHU_PLUGIN_ID, { organizationId: 'org-acme', namespace: 'acme' }).ghost,
      publicFeishuInstall({ ghost: { namespaceState: 'unconfirmed' } }).ghost,
      publicFeishuInstall({ ghost: { approval: { state: 'invalid' } } }).ghost,
    ];
    for (const impostor of impostors) {
      const result = await run({
        findTrustedXdGhostForScript: () => feishu.ghost,
        findTrustedPublicFeishuGhostForScript: () => impostor,
        isScriptGhostAccountConnected: () => true,
      }, [feishu.ghost, impostor]);
      expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_NOT_FOUND' });
      expect(result.dispatched).toEqual([]);
      expect(result.feishuStatus?.state).toBe('ghost-missing');
    }
  });

  it('does not open Jira capabilities to public market plugins', async () => {
    for (const installs of [[publicFeishuInstall()], [publicMarketInstall('xd-atlassian')]]) {
      const result = await scenario(installs, XD_ACCOUNT, { method: 'jira.get', params: { issue_key: 'DING-1' } });
      expect(result.outcome).toEqual({ kind: 'failed', code: 'GHOST_NOT_FOUND' });
      expect(result.dispatched).toEqual([]);
      expect(result.jiraStatus).toEqual({ capability: 'jira.read', state: 'ghost-missing', ghostName: 'xd-atlassian' });
    }
  });

  it('keeps serving Jira from the trusted XD install', async () => {
    const atlassian = organizationMarketInstall('xd-atlassian', { organizationId: 'org-xd', namespace: 'xd' });
    const result = await scenario([atlassian, publicFeishuInstall()], XD_ACCOUNT, {
      method: 'jira.get', params: { issue_key: 'DING-1' },
    });
    expect(result.dispatched).toEqual([{
      ghostId: '_ns__xd__xd-atlassian',
      tool: 'jira_issues',
      args: { action: 'get', issue_key: 'DING-1' },
      callId: expect.any(String),
      usageSource: 'automatic',
    }]);
    expect(result.jiraStatus).toEqual({ capability: 'jira.read', state: 'ok' });
  });
});
