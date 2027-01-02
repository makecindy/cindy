import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  ACTION_INVOKE_TIMEOUTS_MS,
  canCoalesceRemoteListing,
  CONTROLLER_COALESCIBLE_LISTING_CHANNELS,
  DEVICE_SHARE_CHANNEL,
  DL_REMOTE_TERMINAL_CHANNEL,
  DL_SESSION_HANDOFF_CHANNEL,
  DL_VOICE_CALL_CHANNEL,
  FILE_PEER_CHANNEL,
  INVOKE_TIMEOUT_OVERRIDES_MS,
  isBackgroundInvoke,
  isBestEffortTeardownInvoke,
  isInteractiveInvoke,
  isPeerResetRetryableInvoke,
  isRemoteAgentBulkInvoke,
  PROVIDER_GROUP_REMOTE_CHANNEL,
  PROVIDER_SHARE_GROUP_STATUS_REQUEST,
  REMOTE_AGENT_CHANNEL,
  REMOTE_DESKTOP_CHANNEL,
  REMOTE_INVOKE_ALLOWLIST,
  SSH_TUNNEL_CHANNEL,
  isControllerCoalescibleListingChannel,
  isPeerResetRetryableReadChannel,
  isRetirableReadChannel,
  isCompletedInvokeRetryableReadChannel,
  normalizeRemoteListingArgsKey,
  resolveRemoteInvokeTimeoutMs,
  TASK_MIGRATION_CHANNEL,
  resolveInvokePriority,
} from '../index.js';

describe('remote invoke policy boundaries', () => {
  it('demotes only explicit group display reads without changing live routing and mutation semantics', () => {
    for (const request of [
      { action: 'view', display: 'roster' }, { action: 'view', display: { memberKey: 'member', details: true } },
      { action: 'manage-share', command: { action: 'quota-account' } },
    ]) {
      expect(resolveInvokePriority('provider-group:remote', undefined, [request])).toBe('background');
      expect(canCoalesceRemoteListing({ channel: 'provider-group:remote', args: [request] })).toBe(false);
    }
    for (const request of [
      { action: 'view' }, { action: 'pick', display: 'roster' }, { action: 'leases' },
      { action: 'manage-share', command: { action: 'set-visibility' } },
    ]) expect(resolveInvokePriority('provider-group:remote', undefined, [request])).toBe('foreground');
    expect(isPeerResetRetryableReadChannel('provider-share:insights:v1')).toBe(false);
  });

  it.each(['desktop', 'mobile'] as const)('allows a repository clone to finish on %s without replaying project creation', (platform) => {
    const channel = 'sidebar-settings:set-project-info';
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ create: true, repositoryUrl: 'https://gitlab.com/a/b' }], platform)).toBe(61 * 60_000);
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ create: true }], platform)).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ repositoryUrl: 'https://gitlab.com/a/b' }], platform)).toBeUndefined();
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
  });
  it.each(['desktop', 'mobile'] as const)('budgets MCP App loading on %s without replaying any operation', (platform) => {
    const channel = 'maker:mcp-apps:v1';
    expect(resolveRemoteInvokeTimeoutMs(channel, ['task', { op: 'open' }], platform)).toBe(120_000);
    for (const op of ['poll', 'message', 'cancel-open', 'teardown'])
      expect(resolveRemoteInvokeTimeoutMs(channel, ['task', { op }], platform)).toBeUndefined();
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
    expect(canCoalesceRemoteListing({ channel, args: ['task', { op: 'open' }] })).toBe(false);
  });
  it('keeps mobile history recovery within the fork budget without retrying writes', () => {
    const channel = 'maker:fork-strip-encrypted';
    expect(resolveRemoteInvokeTimeoutMs(channel, ['source'], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs(channel, ['source'], 'desktop')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('maker:list-active', [], 'mobile')).toBeUndefined();
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
    expect(canCoalesceRemoteListing({ channel, args: ['source'] })).toBe(false);
  });

  it.each(['desktop', 'mobile'] as const)('waits for group sends only on %s without replaying writes', (platform) => {
    const channel = 'maker:remote-resources:invoke';
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ collectionId: 'bot-groups', actionId: 'send' }], platform)).toBe(180_000);
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ collectionId: 'bot-groups', actionId: 'update' }], platform)).not.toBe(180_000);
    expect(resolveRemoteInvokeTimeoutMs(channel, [{ collectionId: 'teammates', actionId: 'send' }], platform)).not.toBe(180_000);
    expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
  });

  it('gives predictions the host budget on both controllers without automatic link retries', () => {
    expect(resolveRemoteInvokeTimeoutMs('maker:predict-prompt', [], 'mobile')).toBe(45_000);
    expect(resolveRemoteInvokeTimeoutMs('maker:predict-prompt', [], 'desktop')).toBe(45_000);
    expect(isPeerResetRetryableReadChannel('maker:predict-prompt')).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel('maker:predict-prompt')).toBe(false);
  });

  it('waits for a slow agent start on both controllers instead of timing out at 30s', () => {
    expect(resolveRemoteInvokeTimeoutMs('maker:create-session', [{}], 'desktop')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('maker:create-session', [{}], 'mobile')).toBe(120_000);
    expect(isPeerResetRetryableReadChannel('maker:create-session')).toBe(false);
  });
  it('waits for slow Orca team enable and worker creation on desktop while mobile keeps its 65s budget', () => {
    for (const channel of ['maker:session:enable-orca', 'maker:worker:create']) {
      expect(resolveRemoteInvokeTimeoutMs(channel, [], 'desktop')).toBe(120_000);
      expect(resolveRemoteInvokeTimeoutMs(channel, [], 'mobile')).toBe(65_000);
    }
  });

  it.each(['desktop', 'mobile'] as const)('budgets device-share execute and control operations on %s without throwing on incomplete args', (platform) => {
    expect(resolveRemoteInvokeTimeoutMs(DEVICE_SHARE_CHANNEL, [{ op: 'execute' }], platform)).toBe(16 * 60_000);
    expect(resolveRemoteInvokeTimeoutMs(DEVICE_SHARE_CHANNEL, [{ op: 'prepare' }], platform)).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs(DEVICE_SHARE_CHANNEL, [{ op: 'describe' }], platform)).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs(DEVICE_SHARE_CHANNEL, [{ op: 'cancel' }], platform)).toBe(120_000);
    for (const malformed of [undefined, [], [undefined], [null], [{}], [123], ['execute'], [['execute']]]) {
      expect(resolveRemoteInvokeTimeoutMs(DEVICE_SHARE_CHANNEL, malformed as unknown[] | undefined, platform)).toBe(120_000);
    }
    expect(ACTION_INVOKE_TIMEOUTS_MS).toContain(16 * 60_000);
    expect(ACTION_INVOKE_TIMEOUTS_MS).toContain(120_000);
    expect(resolveRemoteInvokeTimeoutMs('maker:list-active', [], platform)).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('maker:compact-session', [], platform)).toBe(11 * 60_000);
  });
  it.each(['local-db:sessions:list', 'local-db:sessions:get', 'local-db:sessions:get-many', 'local-db:sessions:interrupted-pending', 'maker:list-active'])(
    'explicitly permits retrying completed %s reads', (channel) => {
      expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(true);
    },
  );

  it.each([
    'maker:remote-resources:list', 'maker:remote-resources:get',
    'local-db:bots:list', 'local-db:bots:get',
    'maker:send', 'maker:input:enqueue',
    'maker:get-capabilities', 'maker:provider:list', 'maker:git-safety:get',
    'maker:schedule:list-sidebar-index-runs', 'unknown:list', undefined,
  ])('does not infer completed retry safety for %s from listing, peer-reset or background classification', (channel) => {
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
  });

  it('allows retrying a read without sharing a snapshot from before a write', () => {
    expect(isPeerResetRetryableReadChannel('local-db:sessions:get')).toBe(true);
    expect(isPeerResetRetryableReadChannel('local-db:sessions:get-many')).toBe(true);
    expect(canCoalesceRemoteListing({ channel: 'local-db:sessions:get-many', args: [['id']] })).toBe(false);
    expect(canCoalesceRemoteListing({ channel: 'local-db:sessions:get', args: ['id'] })).toBe(false);
    expect(isPeerResetRetryableReadChannel('local-db:sessions:list')).toBe(true);
    expect(canCoalesceRemoteListing({ channel: 'local-db:sessions:list', args: [] })).toBe(true);
    expect(canCoalesceRemoteListing({ channel: 'local-db:sessions:list', args: [null, null, { fresh: true }] })).toBe(false);
  });

  it.each(['maker:send', 'maker:create-session', 'maker:schedule:mark-run-read', 'unknown:read'])(
    'does not infer retry or coalescing permission from %s', (channel) => {
      expect(isPeerResetRetryableReadChannel(channel)).toBe(false);
      expect(canCoalesceRemoteListing({ channel, args: [] })).toBe(false);
    },
  );

  it.each([
    'maker:remote-resources:list', 'maker:remote-resources:manifest', 'maker:schedule:list',
    'maker:schedule:list-sidebar-index-runs', 'sidebar-settings:get-project-aliases',
    'local-db:project-aliases:list', 'local-db:sessions:interrupted-pending', 'maker:session-in-turn',
    'maker:get-capabilities', 'maker:list-available-agents', 'maker:session-background-tasks:list',
    'maker:background-task:output-tail', 'maker:get-workflow-progress',
  ])('retries and retires the %s snapshot after a peer reset', channel => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(channel)).toBe(true);
    expect(isPeerResetRetryableInvoke(channel, [])).toBe(true);
    expect(isRetirableReadChannel(channel)).toBe(true);
  });

  it('reissues history snapshots without attaching a shrinking deadline to direct-to-relay retransmissions', () => {
    const channel = 'local-db:history:query';
    expect(REMOTE_INVOKE_ALLOWLIST.has(channel)).toBe(true);
    expect(isPeerResetRetryableInvoke(channel, [])).toBe(true);
    expect(isRetirableReadChannel(channel)).toBe(false);
  });

  it('preserves schedule index coalescing and allows a new read after a reset', () => {
    const channel = 'maker:schedule:list-sidebar-index-runs';
    expect(canCoalesceRemoteListing({ channel, args: [] })).toBe(true);
    expect(isPeerResetRetryableReadChannel(channel)).toBe(true);
    expect(isCompletedInvokeRetryableReadChannel(channel)).toBe(false);
  });

  it.each([
    'device-link:subscribe', 'device-link:unsubscribe', 'device-link:wol:wake:v1', 'maker:send',
    'maker:remote-resources:get', 'maker:remote-resources:invoke', 'maker:subscription-accounts',
    'maker:usage:account', 'maker:schedule:run-now', 'maker:schedule:mark-run-read', 'maker:refresh-plugin-engines',
  ])('keeps %s out of unordered reads and result retirement', channel => {
    expect(isPeerResetRetryableInvoke(channel, [{ topics: ['sessions'], action: 'login', op: 'wake' }])).toBe(false);
    expect(isRetirableReadChannel(channel)).toBe(false);
  });

  it('limits catalog retries to snapshots without live probes or model discovery', () => {
    expect(isPeerResetRetryableInvoke('maker:provider:list', [])).toBe(true);
    expect(isPeerResetRetryableInvoke('maker:provider:list', [{ liveShareCatalog: true }])).toBe(false);
    expect(isPeerResetRetryableInvoke('maker:provider:list', [{ [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: true }])).toBe(false);
    expect(isPeerResetRetryableInvoke('maker:list-plugin-engines', [])).toBe(true);
    expect(isPeerResetRetryableInvoke('maker:list-plugin-engines', [{ includeIcons: false }])).toBe(false);
    expect(isRetirableReadChannel('maker:list-plugin-engines')).toBe(false);
    expect(isRetirableReadChannel('maker:provider:list')).toBe(false);
  });

  it('keeps remote resource listings, model catalog reads and project icon reads at background priority so foreground task reads are not starved', () => {
    for (const channel of [
      'maker:remote-resources:manifest',
      'maker:remote-resources:list',
      'maker:model-catalog:read',
      'maker:provider:models-auto-refresh',
      'ghosts:composer-list',
      'sidebar-settings:get-project-auto-icon',
      'sidebar-settings:get-project-icon-image',
    ]) {
      expect(isBackgroundInvoke(channel)).toBe(true);
      expect(resolveInvokePriority(channel)).toBe('background');
      expect(isInteractiveInvoke(channel)).toBe(false);
    }
    for (const channel of ['local-db:sessions:patch-meta', 'maker:schedule:mark-run-read']) {
      expect(isInteractiveInvoke(channel)).toBe(true);
      expect(resolveInvokePriority(channel, true)).toBe('interactive');
      expect(isBackgroundInvoke(channel)).toBe(false);
    }
    expect(isPeerResetRetryableReadChannel('maker:model-catalog:read')).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel('maker:model-catalog:read')).toBe(false);
    expect(resolveInvokePriority('local-db:messages:view')).toBe('foreground');
    expect(resolveInvokePriority('local-db:sessions:list')).toBe('foreground');
  });

  it('defaults remote-desktop screens to background and only demotes capabilities with an explicit hint', () => {
    const capabilities = [{ op: 'capabilities' }];
    expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, true, capabilities)).toBe('background');
    for (const op of ['screens', 'capabilities'] as const) {
      expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, false, [{ op }])).toBe('foreground');
      expect(isInteractiveInvoke(REMOTE_DESKTOP_CHANNEL, [{ op }])).toBe(false);
      expect(isPeerResetRetryableInvoke(REMOTE_DESKTOP_CHANNEL, [{ op }])).toBe(false);
      expect(canCoalesceRemoteListing({ channel: REMOTE_DESKTOP_CHANNEL, args: [{ op }] })).toBe(false);
    }
    const screens = [{ op: 'screens' }];
    expect(isBackgroundInvoke(REMOTE_DESKTOP_CHANNEL, screens)).toBe(true);
    expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, undefined, screens)).toBe('background');
    for (const args of [
      capabilities,
      [{ op: 'offer' }],
      [{ op: 'answer' }],
      [{ op: 'start' }],
      [{ op: 'stop' }],
      [{ op: 'input' }],
      [{ op: 'heartbeat' }],
      [{ op: 'credential', version: 1, kind: 'status' }],
      [{ op: 'ice' }],
      [{ op: 'frame' }],
      [{ op: 'permissions', action: 'check' }],
      [{ op: 'screenShape' }],
      [{ op: 'windowAction', action: 'list' }],
      [{ op: 'clipboard', action: 'copy' }],
      undefined,
      [],
      [null],
      [['screens']],
      ['screens'],
    ]) {
      expect(isBackgroundInvoke(REMOTE_DESKTOP_CHANNEL, args)).toBe(false);
      expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, undefined, args)).toBe('foreground');
    }
  });

  it('keeps mobile execution budgets and desktop defaults separate', () => {
    expect(resolveRemoteInvokeTimeoutMs('maker:send', [], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs('maker:send', [], 'desktop')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('maker:schedule:list', [], 'mobile')).toBe(40_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:remote-desktop:v1', [{ op: 'heartbeat' }], 'mobile')).toBe(5_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:remote-desktop:v1', [{ op: 'heartbeat' }], 'desktop')).toBe(59_000);
    for (const platform of ['desktop', 'mobile'] as const) {
      expect(resolveRemoteInvokeTimeoutMs('device-link:remote-desktop:v1', [{ op: 'ice', retire: true }], platform)).toBe(8_000);
      expect(resolveRemoteInvokeTimeoutMs('device-link:remote-desktop:v1', [{ op: 'ice' }], platform)).toBe(59_000);
    }
    expect(resolveRemoteInvokeTimeoutMs('unknown:read', [], 'mobile')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-file://open?path=/a.webm', prepareOnly: true }], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-file://open?path=/a.webm', prepareOnly: true }], 'desktop')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-file://open?path=/a.webm', prepareOnly: false }], 'mobile')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-file://open?path=/a.webm', prepareOnly: true, videoCompat: 'mp4' }], 'mobile')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-file://open?path=/a.webm', prepareOnly: true, videoCompat: 'mp4' }], 'desktop')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-file://open?path=/a.webm', prepareOnly: false }], 'desktop')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-image://s/a.png' }], 'desktop')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-image://s/a.png', skipCache: true }], 'desktop')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-image://s/a.png' }], 'mobile')).toBe(120_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-file://open?path=/a.mp4', fileExport: { action: 'status', transferId: 't1' } }], 'desktop')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{ url: 'xdt-file://open?path=/a.mp4', fileExport: { action: 'status', transferId: 't1' } }], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{}], 'desktop')).toBeUndefined();
    expect(resolveRemoteInvokeTimeoutMs('device-link:media:fetch', [{}], 'mobile')).toBe(30_000);
    expect(resolveRemoteInvokeTimeoutMs(FILE_PEER_CHANNEL, [{ action: 'open', connection: 'a', url: 'xdt-file://open?path=/a.webm', videoCompat: 'mp4' }], 'mobile')).toBe(120_000);
  });
  it('gives the read-only task copy estimate a longer budget than other copy requests', () => {
    const budget = (action: string) =>
      resolveRemoteInvokeTimeoutMs(TASK_MIGRATION_CHANNEL, [{ action, sessionId: 's' }], 'desktop');
    expect(budget('estimate')).toBe(3 * 60_000);
    expect(budget('receive')).toBe(30 * 60_000);
    expect(budget('status')).toBe(30_000);
    expect(budget('caps')).toBe(30_000);
  });

  it.each(['desktop', 'mobile'] as const)('gives cross-computer handoff compact the 11-minute budget on %s while keeping other actions at 65s', (platform) => {
    expect(resolveRemoteInvokeTimeoutMs(DL_SESSION_HANDOFF_CHANNEL, [{ action: 'control-session', sessionId: 's', control: { action: 'compact' } }], platform)).toBe(11 * 60_000);
    for (const args of [
      [{ action: 'control-session', sessionId: 's', control: { action: 'pause' } }],
      [{ action: 'set-runtime', sessionId: 's' }],
      [{ sessionId: 's', message: 'hi' }],
    ]) {
      expect(resolveRemoteInvokeTimeoutMs(DL_SESSION_HANDOFF_CHANNEL, args, platform)).toBe(65_000);
    }
    expect(isPeerResetRetryableReadChannel(DL_SESSION_HANDOFF_CHANNEL)).toBe(false);
    expect(isCompletedInvokeRetryableReadChannel(DL_SESSION_HANDOFF_CHANNEL)).toBe(false);
  });

  it('normalizes equivalent session listing args while isolating distinct filters and wire flags', () => {
    expect(isControllerCoalescibleListingChannel('local-db:sessions:list')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:get-capabilities')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:provider:list')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:schedule:list-sidebar-index-runs')).toBe(true);
    expect(isControllerCoalescibleListingChannel('ghosts:composer-list')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:model-catalog:read')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:list-agent-commands')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:list-agent-skills')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:list-available-agents')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:list-plugin-engines')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:remote-resources:manifest')).toBe(true);
    expect(isControllerCoalescibleListingChannel('local-db:sessions:get')).toBe(false);
    expect(isControllerCoalescibleListingChannel('maker:send')).toBe(false);

    const claudeCap = normalizeRemoteListingArgsKey('maker:get-capabilities', ['claude-code']);
    const codexCap = normalizeRemoteListingArgsKey('maker:get-capabilities', ['codex']);
    expect(claudeCap).toEqual({ key: 'maker:get-capabilities\u0000["claude-code"]', fresh: false });
    expect(codexCap?.key).not.toBe(claudeCap?.key);
    const baseProviders = normalizeRemoteListingArgsKey('maker:provider:list', []);
    const capProviders = normalizeRemoteListingArgsKey('maker:provider:list', [{ capabilities: ['provider-logo-kinds-v2'] }]);
    expect(baseProviders).toEqual({ key: 'maker:provider:list\u0000[]', fresh: false });
    expect(capProviders?.key).not.toBe(baseProviders?.key);

    const base = normalizeRemoteListingArgsKey('local-db:sessions:list', []);
    expect(base).toEqual({ key: 'local-db:sessions:list\u0000[20,"all",false]', fresh: false });
    expect(normalizeRemoteListingArgsKey('local-db:sessions:list', [20, 'all', { includePinned: false }])).toEqual(base);
    expect(normalizeRemoteListingArgsKey('local-db:sessions:list', [null, null, { tagCatalog: 1 }])).toEqual(base);
    expect(normalizeRemoteListingArgsKey('local-db:sessions:list', [20, 'all', { fresh: true }])).toEqual({
      key: base!.key,
      fresh: true,
    });

    const withWire = normalizeRemoteListingArgsKey(
      'local-db:sessions:list',
      [20, 'all', { tagCatalog: 1, fresh: true }],
      { preserveWireEncodingFlags: true },
    );
    const withWireNonFresh = normalizeRemoteListingArgsKey(
      'local-db:sessions:list',
      [undefined, undefined, { tagCatalog: 1 }],
      { preserveWireEncodingFlags: true },
    );
    expect(withWire).toEqual({ key: withWireNonFresh!.key, fresh: true });
    expect(withWire!.key).not.toBe(base!.key);

    const distinctCases: unknown[][] = [
      [50, 'all', { includePinned: false }],
      [20, 'active', { includePinned: false }],
      [20, 'archived', { includePinned: false }],
      [20, 'all', { includePinned: true }],
      [20, 'all', { includePinned: false, workdir: '/repo-a' }],
    ];
    const keys = new Set(distinctCases.map((args) => normalizeRemoteListingArgsKey('local-db:sessions:list', args)?.key));
    expect(keys.size).toBe(distinctCases.length);
    expect(keys.has(base!.key)).toBe(false);

    const scheduleFull = normalizeRemoteListingArgsKey('maker:schedule:list-sidebar-index-runs', []);
    expect(scheduleFull).toEqual({ key: 'maker:schedule:list-sidebar-index-runs\u0000[]', fresh: false });
    for (const equiv of [undefined, [undefined], [null], [{}], [{ compact: false }]]) {
      expect(normalizeRemoteListingArgsKey('maker:schedule:list-sidebar-index-runs', equiv)).toEqual(scheduleFull);
    }
    const scheduleCompact = normalizeRemoteListingArgsKey('maker:schedule:list-sidebar-index-runs', [{ compact: true }]);
    expect(scheduleCompact).toEqual({
      key: 'maker:schedule:list-sidebar-index-runs\u0000[{"compact":true}]',
      fresh: false,
    });
    expect(scheduleCompact!.key).not.toBe(scheduleFull!.key);
    expect(
      normalizeRemoteListingArgsKey('maker:schedule:list-sidebar-index-runs', [{ compact: true }], {
        preserveWireEncodingFlags: false,
      }),
    ).toEqual(scheduleCompact);

    expect(normalizeRemoteListingArgsKey('maker:provider:list', [{ liveShareCatalog: true }])).toBeNull();
    expect(normalizeRemoteListingArgsKey('maker:provider:list', [{ [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: true }])).toBeNull();
    expect(normalizeRemoteListingArgsKey('maker:model-catalog:read', [{ op: 'locations' }])).toEqual({
      key: 'maker:model-catalog:read\u0000[{"op":"locations"}]',
      fresh: false,
    });
    expect(normalizeRemoteListingArgsKey('maker:model-catalog:read', [{ op: 'retry-share-directory', agentDeviceId: 'share:a' }])).toBeNull();
    expect(
      normalizeRemoteListingArgsKey('maker:model-catalog:read', [{
        op: 'read',
        agentDeviceId: 'share:a',
        channel: 'maker:provider:list',
        args: [{ liveShareCatalog: true }],
      }]),
    ).toBeNull();
    expect(
      normalizeRemoteListingArgsKey('maker:model-catalog:read', [{
        op: 'read',
        agentDeviceId: 'share:a',
        channel: 'maker:provider:list',
        args: [{ [PROVIDER_SHARE_GROUP_STATUS_REQUEST]: true }],
      }]),
    ).toBeNull();
    expect(
      normalizeRemoteListingArgsKey('maker:model-catalog:read', [{
        channel: 'maker:provider:list',
        args: [],
        op: 'read',
        agentDeviceId: 'dev-a',
      }]),
    ).toEqual(
      normalizeRemoteListingArgsKey('maker:model-catalog:read', [{
        op: 'read',
        agentDeviceId: 'dev-a',
        channel: 'maker:provider:list',
        args: [],
      }]),
    );
    expect(canCoalesceRemoteListing({ channel: 'maker:model-catalog:read', args: [{ op: 'retry-share-directory', agentDeviceId: 'share:a' }] })).toBe(false);

    const skillBase = normalizeRemoteListingArgsKey('maker:list-agent-skills', ['claude-code', { workingDir: '/repo' }]);
    expect(normalizeRemoteListingArgsKey('maker:list-agent-skills', ['claude-code', { workingDir: '/repo', forceReload: false }])).toEqual(skillBase);
    expect(normalizeRemoteListingArgsKey('maker:list-agent-skills', ['claude-code', { workingDir: '/repo', forceReload: true }])).toEqual({
      key: skillBase!.key,
      fresh: true,
    });
    expect(canCoalesceRemoteListing({ channel: 'maker:list-agent-skills', args: ['claude-code', { workingDir: '/repo', forceReload: true }] })).toBe(false);
    expect(canCoalesceRemoteListing({ channel: 'maker:list-agent-skills', args: ['claude-code', { workingDir: '/repo' }] })).toBe(true);

    const commandBase = normalizeRemoteListingArgsKey('maker:list-agent-commands', ['pi', { sessionId: 's1', allowManagedPiPackagePreview: true }]);
    expect(commandBase).toEqual(normalizeRemoteListingArgsKey('maker:list-agent-commands', ['pi', { allowManagedPiPackagePreview: true, sessionId: 's1' }]));
    expect(normalizeRemoteListingArgsKey('maker:list-agent-commands', ['pi', { forceReload: false }])).toEqual(normalizeRemoteListingArgsKey('maker:list-agent-commands', ['pi', undefined]));
    expect(normalizeRemoteListingArgsKey('maker:list-agent-commands', ['pi', { forceReload: true }])).toEqual({
      key: normalizeRemoteListingArgsKey('maker:list-agent-commands', ['pi', undefined])!.key,
      fresh: true,
    });
    expect(canCoalesceRemoteListing({ channel: 'maker:list-agent-commands', args: ['pi', { forceReload: true }] })).toBe(false);
    expect(canCoalesceRemoteListing({ channel: 'maker:list-agent-commands', args: ['pi', { forceReload: false }] })).toBe(true);
    expect(normalizeRemoteListingArgsKey('maker:list-agent-commands', ['pi', null])).toBeNull();
    expect(normalizeRemoteListingArgsKey('maker:list-agent-commands', ['pi', new Date()])).toBeNull();
    expect(normalizeRemoteListingArgsKey('maker:list-agent-skills', ['claude-code', null])).toBeNull();
    expect(normalizeRemoteListingArgsKey('maker:list-agent-skills', ['claude-code', new Date()])).toBeNull();

    const composerA = normalizeRemoteListingArgsKey('ghosts:composer-list', ['/repo-a', { iconRefs: 1, knownIcons: ['b', 'a', 'b'], omitIcons: false }]);
    const composerASame = normalizeRemoteListingArgsKey('ghosts:composer-list', ['/repo-a', { knownIcons: ['a', 'b'], iconRefs: 1 }]);
    const composerB = normalizeRemoteListingArgsKey('ghosts:composer-list', ['/repo-b', { iconRefs: 1, knownIcons: ['a', 'b'] }]);
    const composerOmit = normalizeRemoteListingArgsKey('ghosts:composer-list', ['/repo-a', { iconRefs: 1, omitIcons: true, knownIcons: ['a', 'b'] }]);
    const composerLegacy = normalizeRemoteListingArgsKey('ghosts:composer-list', ['/repo-a']);
    expect(composerA).toEqual(composerASame);
    expect(composerB?.key).not.toBe(composerA?.key);
    expect(composerOmit?.key).not.toBe(composerA?.key);
    expect(composerLegacy?.key).not.toBe(composerA?.key);
    for (const invalidComposerArgs of [
      [null],
      [null, { iconRefs: 1 }],
      ['/repo-a', null],
      ['/repo-a', {}],
      ['/repo-a', { omitIcons: false }],
      ['/repo-a', { knownIcons: [] }],
      ['/repo-a', new Date()],
      ['/repo-a', { iconRefs: 1, knownIcons: Array.from({ length: 513 }, () => 'a'.repeat(32)) }],
    ]) {
      expect(normalizeRemoteListingArgsKey('ghosts:composer-list', invalidComposerArgs)).toBeNull();
      expect(canCoalesceRemoteListing({ channel: 'ghosts:composer-list', args: invalidComposerArgs })).toBe(false);
    }
  });
});

describe('properties from fix history', () => {
  const SPECIAL_CHANNELS = [
    DEVICE_SHARE_CHANNEL,
    TASK_MIGRATION_CHANNEL,
    REMOTE_AGENT_CHANNEL,
    DL_VOICE_CALL_CHANNEL,
    PROVIDER_GROUP_REMOTE_CHANNEL,
    FILE_PEER_CHANNEL,
    REMOTE_DESKTOP_CHANNEL,
    DL_SESSION_HANDOFF_CHANNEL,
    'maker:mcp-apps:v1',
    'maker:remote-resources:invoke',
    'sidebar-settings:set-project-info',
    'maker:schedule:list',
    'device-link:subscribe',
  ];
  const channelArb = fc.oneof(
    fc.constantFrom(...SPECIAL_CHANNELS),
    fc.constantFrom(...REMOTE_INVOKE_ALLOWLIST),
    fc.constantFrom(...Object.keys(INVOKE_TIMEOUT_OVERRIDES_MS)),
    fc.string({ maxLength: 24 }).filter((name) => !(name in Object.prototype)),
  );
  const weird = fc.oneof(
    fc.constant(undefined),
    fc.constant(null),
    fc.boolean(),
    fc.integer(),
    fc.double(),
    fc.string({ maxLength: 8 }),
    fc.constant([]),
  );
  const requestArb = fc.oneof(
    weird,
    fc.record(
      {
        op: fc.oneof(
          fc.constantFrom('poll', 'call', 'reply', 'close', 'open', 'push', 'upload', 'start', 'audio', 'ping',
            'end', 'interrupt', 'heartbeat', 'ice', 'open-session', 'set-muted', 'screens', 'capabilities',
            'execute', 'prepare', 'describe', 'cancel'),
          weird,
        ),
        action: fc.oneof(
          fc.constantFrom('receive', 'estimate', 'view', 'manage-share', 'stream-rpc', 'control-session', 'pick'),
          weird,
        ),
        method: fc.oneof({ arbitrary: fc.constantFrom('send', 'steer', 'abort', 'requestGracefulStop', 'stopBackgroundTask', 'read'), weight: 3 }, weird),
        timeoutMs: fc.oneof(fc.integer({ min: -10, max: 2 ** 40 }), fc.double(), weird),
        collectionId: fc.oneof({ arbitrary: fc.constantFrom('bot-groups', 'pi-kernel', 'x'), weight: 3 }, weird),
        actionId: fc.oneof({ arbitrary: fc.constantFrom('send', 'install', 'x'), weight: 3 }, weird),
        create: fc.oneof({ arbitrary: fc.constant(true), weight: 3 }, weird),
        repositoryUrl: fc.oneof({ arbitrary: fc.constant('https://example.com/r.git'), weight: 3 }, weird),
        retire: fc.oneof({ arbitrary: fc.constant(true), weight: 3 }, weird),
        display: fc.oneof({ arbitrary: fc.constant('roster'), weight: 3 }, weird),
        command: fc.oneof(fc.record({ action: fc.oneof({ arbitrary: fc.constant('quota-account'), weight: 3 }, weird) }), weird),
        control: fc.oneof(fc.record({ action: fc.oneof({ arbitrary: fc.constant('compact'), weight: 3 }, weird) }), weird),
        payload: fc.oneof(
          fc.record({ json: fc.oneof(fc.record({ type: fc.constantFrom('interaction', 'callback', 'error', 'data') }), weird) }),
          weird,
        ),
        waitMs: fc.oneof(fc.integer({ min: 0, max: 60_000 }), weird),
      },
      { requiredKeys: [] },
    ),
  );
  const argsArb = fc.oneof(fc.constant(undefined), { arbitrary: fc.array(requestArb, { minLength: 1, maxLength: 3 }), weight: 6 });

  it('property: every controller wait fits inside the host orphan/outbox ceiling, on both controllers', () => {
    const hostCeilingMs = Math.max(30_000, ...Object.values(INVOKE_TIMEOUT_OVERRIDES_MS), ...ACTION_INVOKE_TIMEOUTS_MS);
    fc.assert(
      fc.property(channelArb, argsArb, fc.constantFrom('desktop' as const, 'mobile' as const), (channel, args, platform) => {
        const timeout = resolveRemoteInvokeTimeoutMs(channel, args as unknown[] | undefined, platform);
        if (timeout === undefined) return;
        expect(Number.isFinite(timeout) && timeout > 0).toBe(true);
        expect(timeout).toBeLessThanOrEqual(hostCeilingMs);
      }),
      { seed: 0x6c01, numRuns: 5000 },
    );
  });

  it('property: priority is total, a hint never demotes an interactive write, and recovery/retryable reads are never parked', () => {
    fc.assert(
      fc.property(channelArb, argsArb, fc.constantFrom(undefined, true, false), (channel, args, hint) => {
        const list = args as unknown[] | undefined;
        const priority = resolveInvokePriority(channel, hint, list);
        expect(['interactive', 'foreground', 'background']).toContain(priority);
        const interactive = isInteractiveInvoke(channel, list);
        if (interactive) expect(priority).toBe('interactive');
        expect(interactive && isBackgroundInvoke(channel, list)).toBe(false);
        if (isPeerResetRetryableInvoke(channel, list)) expect(interactive).toBe(false);
        if (isCompletedInvokeRetryableReadChannel(channel)) {
          expect(resolveInvokePriority(channel, undefined, list)).not.toBe('background');
        }
      }),
      { seed: 0x6c02, numRuns: 5000 },
    );
  });

  const SESSION_LIST = 'local-db:sessions:list';
  function handlerView(args: unknown[], preserveWire: boolean) {
    const [limit, status, options] = args;
    const n = typeof limit === 'number' ? limit : Number(limit);
    const cap = !Number.isFinite(n) || n <= 0 ? 20 : Math.min(Math.max(Math.floor(n), 1), 1_000);
    const opts = options && typeof options === 'object' ? (options as Record<string, unknown>) : {};
    const extras = Object.fromEntries(
      Object.entries(opts).filter(([key, value]) => value !== undefined
        && !((key === 'fresh' || key === 'includePinned') && typeof value === 'boolean')
        && !(!preserveWire && key === 'tagCatalog' && value === 1)),
    );
    return {
      cap,
      status: status === 'active' || status === 'archived' ? status : 'all',
      includePinned: opts.includePinned === true,
      extras: JSON.stringify(Object.keys(extras).sort().map((key) => [key, extras[key]])),
    };
  }
  const listingArgsArb = fc.tuple(
    fc.constantFrom(undefined, null, 20, 1, 0, -3, 1.7, 50, 1_000, 1_001, 1e9, Number.NaN, Number.POSITIVE_INFINITY, '20'),
    fc.constantFrom(undefined, null, 'all', 'active', 'archived', 'bogus', 3),
    fc.oneof(
      fc.constantFrom(undefined, null, [] as unknown),
      fc.record(
        {
          fresh: fc.oneof(fc.boolean(), fc.constant('yes')),
          includePinned: fc.oneof(fc.boolean(), fc.constant(1)),
          tagCatalog: fc.constantFrom(1, 0, true),
          workdir: fc.constantFrom('/repo-a', '/repo-b'),
          before: fc.record({ updatedAt: fc.integer({ min: 0, max: 3 }), id: fc.constantFrom('a', 'b') }),
        },
        { requiredKeys: [] },
      ),
    ),
  ).map(([limit, status, options]) => [limit, status, options] as unknown[]);

  it('property: a session-list coalescing key is shared only by reads the host answers identically', () => {
    fc.assert(
      fc.property(listingArgsArb, listingArgsArb, fc.boolean(), (left, right, preserveWire) => {
        const options = { preserveWireEncodingFlags: preserveWire };
        const a = normalizeRemoteListingArgsKey(SESSION_LIST, left, options);
        const b = normalizeRemoteListingArgsKey(SESSION_LIST, right, options);
        if (a) expect(a.key.length).toBeLessThanOrEqual(4 * 1024);
        if (a && b && a.key === b.key) expect(handlerView(left, preserveWire)).toEqual(handlerView(right, preserveWire));
        if (a) {
          const opts = left[2] && typeof left[2] === 'object' && !Array.isArray(left[2]) ? (left[2] as Record<string, unknown>) : undefined;
          expect(a.fresh).toBe(opts?.fresh === true);
        }
      }),
      { seed: 0x6c03, numRuns: 1500 },
    );
  });

  it('classifies only best-effort session teardown ops and never durable remote-agent closes', () => {
    expect(isBestEffortTeardownInvoke(FILE_PEER_CHANNEL, [{ action: 'close', connection: 'c1' }])).toBe(true);
    expect(isBestEffortTeardownInvoke(SSH_TUNNEL_CHANNEL, [{ action: 'close', tunnelId: 'tunnel_0123456789abcdef' }])).toBe(true);
    expect(isBestEffortTeardownInvoke(DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'close', sessionId: 't1' }])).toBe(true);
    expect(isBestEffortTeardownInvoke(DL_VOICE_CALL_CHANNEL, [{ op: 'end', callId: 'v1' }])).toBe(true);
    for (const [channel, args] of [
      [FILE_PEER_CHANNEL, [{ action: 'open' }]],
      [SSH_TUNNEL_CHANNEL, [{ action: 'open', tunnelId: 'tunnel_0123456789abcdef' }]],
      [SSH_TUNNEL_CHANNEL, [{ action: 'read', tunnelId: 'tunnel_0123456789abcdef', offset: 0 }]],
      [SSH_TUNNEL_CHANNEL, [{ action: 'write', tunnelId: 'tunnel_0123456789abcdef', seq: 0, data: 'AA==' }]],
      [DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'open' }]],
      [DL_VOICE_CALL_CHANNEL, [{ op: 'start' }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'close', runId: 'r1' }]],
      [FILE_PEER_CHANNEL, undefined],
      [FILE_PEER_CHANNEL, []],
      [FILE_PEER_CHANNEL, [null]],
      [FILE_PEER_CHANNEL, [['close']]],
      [SSH_TUNNEL_CHANNEL, [null]],
      ['maker:send', [{ action: 'close' }]],
    ] as const) {
      expect(isBestEffortTeardownInvoke(channel, args), `${channel}:${JSON.stringify(args)}`).toBe(false);
    }
  });

  it('classifies only remote-agent uploads and non-interactive replies as bulk invokes', () => {
    for (const args of [
      [{ op: 'upload', uploadId: 'u1', index: 0, data: 'AA==' }],
      [{ op: 'reply', runId: 'r1', requestId: 'q1', payload: { json: { type: 'http', status: 200, headers: [] } } }],
      [{ op: 'reply', runId: 'r1', requestId: 'q1', payload: { uploadId: 'u1', chunks: 2, bytes: 1024 } }],
    ]) {
      expect(isRemoteAgentBulkInvoke(REMOTE_AGENT_CHANNEL, args), JSON.stringify(args)).toBe(true);
    }
    for (const [channel, args] of [
      [REMOTE_AGENT_CHANNEL, [{ op: 'push', runId: 'r1', seq: 1, frames: [] }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'poll', runs: [{ runId: 'r1', cursor: 0 }] }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'open', runId: 'r1' }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'allocate', agentKind: 'codex' }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'caps' }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'close', runId: 'r1' }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'call', runId: 'r1', method: 'send' }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'call', runId: 'r1', method: 'setModel' }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'reply', runId: 'r1', requestId: 'q1', payload: { json: { type: 'interaction', result: {} } } }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'reply', runId: 'r1', requestId: 'q1', payload: { json: { type: 'callback', value: null } } }]],
      [REMOTE_AGENT_CHANNEL, [{ op: 'reply', runId: 'r1', requestId: 'q1', payload: { json: { type: 'error', error: { code: 'E', message: 'm' } } } }]],
      [REMOTE_AGENT_CHANNEL, undefined],
      [REMOTE_AGENT_CHANNEL, []],
      [REMOTE_AGENT_CHANNEL, [null]],
      [REMOTE_AGENT_CHANNEL, [['reply']]],
      ['maker:send', [{ op: 'upload' }]],
    ] as const) {
      expect(isRemoteAgentBulkInvoke(channel, args), `${channel}:${JSON.stringify(args)}`).toBe(false);
    }
  });

  it('property: default spellings of the same session read share a key and arbitrary args never throw', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(undefined, null, 20),
        fc.constantFrom(undefined, null, 'all'),
        fc.constantFrom(undefined, null, {}, { includePinned: false }, { tagCatalog: 1 }, { fresh: true, includePinned: false }),
        fc.array(fc.anything({ withBigInt: true }), { maxLength: 4 }),
        fc.constantFrom(
          SESSION_LIST,
          'maker:get-capabilities',
          'maker:provider:list',
          'ghosts:composer-list',
          'maker:model-catalog:read',
          'maker:list-agent-commands',
          'maker:list-agent-skills',
          'maker:send',
        ),
        (limit, status, options, junk, channel) => {
          expect(normalizeRemoteListingArgsKey(SESSION_LIST, [limit, status, options])?.key)
            .toBe(normalizeRemoteListingArgsKey(SESSION_LIST, [])?.key);
          expect(() => normalizeRemoteListingArgsKey(channel, junk)).not.toThrow();
        },
      ),
      { seed: 0x6c04, numRuns: 600 },
    );
  });

  it('classifies subscription-accounts read as background and normalizes session-switch coalescible reads safely', () => {
    expect(isBackgroundInvoke('maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }])).toBe(true);
    expect(isBackgroundInvoke('maker:subscription-accounts', [{ action: 'switch', providerId: 'openai' }])).toBe(false);
    expect(isBackgroundInvoke('maker:subscription-accounts', [])).toBe(false);

    expect(isControllerCoalescibleListingChannel('maker:subscription-accounts')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:composer-draft:get')).toBe(true);
    expect(isControllerCoalescibleListingChannel('maker:get-pending-interactions')).toBe(true);

    const opts = { allowedChannels: CONTROLLER_COALESCIBLE_LISTING_CHANNELS };
    expect(
      normalizeRemoteListingArgsKey('maker:subscription-accounts', [{ providerId: 'openai', action: 'read' }], opts),
    ).toEqual(
      normalizeRemoteListingArgsKey('maker:subscription-accounts', [{ action: 'read', providerId: 'openai' }], opts),
    );
    expect(
      normalizeRemoteListingArgsKey('maker:subscription-accounts', [{ action: 'remove', providerId: 'openai' }], opts),
    ).toBeNull();
    expect(
      normalizeRemoteListingArgsKey('maker:composer-draft:get', ['session-1'], opts),
    ).toEqual({ key: 'maker:composer-draft:get\u0000["session-1"]', fresh: false });
    expect(normalizeRemoteListingArgsKey('maker:composer-draft:get', [''], opts)).toBeNull();
    expect(normalizeRemoteListingArgsKey('maker:composer-draft:get', [], opts)).toBeNull();
    expect(
      normalizeRemoteListingArgsKey('maker:get-pending-interactions', ['session-1'], opts),
    ).toEqual({ key: 'maker:get-pending-interactions\u0000["session-1"]', fresh: false });
    expect(normalizeRemoteListingArgsKey('maker:get-pending-interactions', [123], opts)).toBeNull();
  });

  it('classifies remote desktop sessions probe as background while keeping forceStop and lockScreen foreground', () => {
    expect(isBackgroundInvoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'sessions' }])).toBe(true);
    expect(isBackgroundInvoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'forceStop' }])).toBe(false);
    expect(isBackgroundInvoke(REMOTE_DESKTOP_CHANNEL, [{ op: 'lockScreen' }])).toBe(false);
    expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, undefined, [{ op: 'sessions' }])).toBe('background');
    expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, undefined, [{ op: 'forceStop' }])).toBe('foreground');
    expect(resolveInvokePriority(REMOTE_DESKTOP_CHANNEL, undefined, [{ op: 'lockScreen' }])).toBe('foreground');
  });
});
