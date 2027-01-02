import { describe, expect, it } from 'vitest';
import {
  ExecutionPolicyIntegrityError,
  adaptAutoReviewToExecutionSubject,
  adaptCloudGroupToExecutionSubject,
  adaptDeviceShareToExecutionSubject,
  adaptImBotToExecutionSubject,
  adaptImHookToExecutionSubject,
  adaptPeerInboxToExecutionSubject,
  adaptPluginImToExecutionSubject,
  adaptProviderShareToExecutionSubject,
  adaptSharedTaskToExecutionSubject,
  assertSealedExecutionSubject,
  createBotLanePermissionEvaluator,
  deriveExecutionActor,
  effectiveBotLanePermissionModeFromPolicy,
  evaluateAutoReviewPolicy,
  evaluateCapabilityPolicy,
  evaluateCredentialBoundary,
  evaluateMessageSourcePolicy,
  evaluateTaskActionPolicy,
  evaluateTurnExecutionPolicy,
  isExternalAutoReviewRequester,
  isSealedExecutionSubject,
  requiresUnattachedExternalMemoryGuard,
  resolveHostExecutionSubject,
  resolveImTurnEffectivePermissionMode,
  type ExecutionCapability,
  type ExecutionSubject,
  type ImBotAdapterChannel,
  type SelfZoneOutlet,
} from '../executionPolicy.js';

const ALL_SELF_OUTLETS: readonly SelfZoneOutlet[] = [
  'desktop',
  'mobile',
  'remote-control',
  'im-owner',
  'im-hook',
  'plugin-im-owner',
  'companion',
  'scheduler',
  'session-handoff',
  'plugin-task',
  'cloud-group-owner',
];

const ALL_CAPABILITIES: readonly ExecutionCapability[] = [
  'workspaceWrite',
  'memory',
  'taskActions',
  'crossSession',
  'outboundIm',
  'discordPersonal',
  'imessageDirect',
  'teammateManagement',
  'plugins',
];

const PERMISSION_MODES = ['ask', 'auto', 'bypassPermissions', 'plan'] as const;

describe('ExecutionPolicyController integrity and anti-tamper guarantees', () => {
  it('rejects forged, cloned, prototype-inherited, and fake-symbol subjects across all evaluators', () => {
    const validSelf = resolveHostExecutionSubject({
      accountScopeActive: true,
      outlet: 'desktop',
    });
    const fakeSymbol = Symbol('cindy.execution-policy.subject-seal');
    const forgedCandidates: unknown[] = [
      null,
      undefined,
      { zone: 'self', outlet: 'desktop' },
      Object.freeze({ zone: 'self', outlet: 'desktop' }),
      Object.freeze({ [fakeSymbol]: true, zone: 'self', outlet: 'desktop' }),
      { ...validSelf },
      Object.freeze({ ...validSelf }),
      Object.create(validSelf),
    ];

    for (const forged of forgedCandidates) {
      expect(isSealedExecutionSubject(forged)).toBe(false);
      expect(() => assertSealedExecutionSubject(forged as ExecutionSubject)).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateTurnExecutionPolicy(forged as ExecutionSubject)).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateTaskActionPolicy(forged as ExecutionSubject, {})).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateCapabilityPolicy(forged as ExecutionSubject, 'outboundIm')).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateAutoReviewPolicy(forged as ExecutionSubject)).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() => evaluateMessageSourcePolicy(forged as ExecutionSubject)).toThrow(
        ExecutionPolicyIntegrityError,
      );
      expect(() =>
        evaluateCredentialBoundary(forged as ExecutionSubject, {
          usesThirdPartySharedProvider: false,
          shareTrusted: false,
        }),
      ).toThrow(ExecutionPolicyIntegrityError);
    }
  });

  it('deeply freezes issued subjects and fails closed when any external or unverified flag is set', () => {
    const selfSubject = resolveHostExecutionSubject({
      accountScopeActive: true,
      outlet: 'companion',
      sessionId: 'sess-1',
      botId: 'bot-1',
    });
    expect(Object.isFrozen(selfSubject)).toBe(true);
    expect(isSealedExecutionSubject(selfSubject)).toBe(true);

    const externalCases = [
      { accountScopeActive: false, outlet: 'desktop' as const },
      { accountScopeActive: true, outlet: 'desktop' as const, sharedTaskGuest: true },
      { accountScopeActive: true, outlet: 'desktop' as const, channelGuest: true },
      { accountScopeActive: true, outlet: 'desktop' as const, channelNonOwner: true },
      { accountScopeActive: true, outlet: 'desktop' as const, peerInboxGuest: true },
      { accountScopeActive: true, outlet: 'desktop' as const, providerShareGuest: true },
      { accountScopeActive: true, outlet: 'desktop' as const, cloudGroupMode: 'chat' as const },
      { accountScopeActive: true, outlet: 'desktop' as const, cloudGroupMode: 'tools' as const },
    ];
    for (const attestation of externalCases) {
      const subject = resolveHostExecutionSubject(attestation);
      expect(subject.zone).toBe('external');
      expect(Object.isFrozen(subject)).toBe(true);
      if (subject.zone === 'external') {
        expect(Object.isFrozen(subject.policy)).toBe(true);
        expect(Object.isFrozen(subject.policy.capabilities)).toBe(true);
      }
    }
  });
});

describe('Self Zone equality across all outlets and permission modes', () => {
  it('never adds turn policy, destructive hard-deny, or capability downgrades on any Self Zone outlet', () => {
    for (const outlet of ALL_SELF_OUTLETS) {
      const subject = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet,
        sessionId: `session-${outlet}`,
      });
      expect(subject.zone).toBe('self');

      for (const mode of PERMISSION_MODES) {
        const turn = evaluateTurnExecutionPolicy(subject, {
          taskPermissionMode: mode,
          guestCapped: true,
        });
        expect(turn).toEqual({
          zone: 'self',
          attachTurnPolicy: false,
          forceConfirmProfile: 'none',
          hardDenyDestructive: false,
          confirmationSurface: 'desktop',
        });
      }

      for (const capability of ALL_CAPABILITIES) {
        expect(evaluateCapabilityPolicy(subject, capability, { sessionStatus: 'active' })).toEqual({
          allowed: true,
          verdict: 'allow',
          zone: 'self',
        });
      }

      expect(evaluateMessageSourcePolicy(subject)).toEqual({
        ownerVerified: true,
        framing: 'owner-neutral',
      });
      expect(evaluateAutoReviewPolicy(subject)).toEqual({
        allowFastApprove: true,
        allowLocalTierFastApprove: true,
        userIntentAuthority: 'owner',
        confirmMemoryAccess: false,
      });
      expect(evaluateAutoReviewPolicy(subject, { leadAuthorizationRevoked: true })).toEqual({
        allowFastApprove: false,
        allowLocalTierFastApprove: true,
        userIntentAuthority: 'owner',
        confirmMemoryAccess: false,
      });
      expect(evaluateAutoReviewPolicy(subject, { hasDelegatedTaskScope: true })).toEqual({
        allowFastApprove: false,
        allowLocalTierFastApprove: false,
        userIntentAuthority: 'owner',
        confirmMemoryAccess: false,
      });
    }
  });

  it('still blocks deleted sessions and enforces plan mode on Self Zone task actions', () => {
    const subject = resolveHostExecutionSubject({
      accountScopeActive: true,
      outlet: 'companion',
    });
    expect(evaluateCapabilityPolicy(subject, 'outboundIm', { sessionStatus: 'deleted' }).allowed).toBe(false);
    expect(
      evaluateTaskActionPolicy(subject, {
        permission: { permissionMode: 'plan', planModeEnabled: false, isCurrent: () => true },
      }),
    ).toMatchObject({ verdict: 'deny' });
    expect(
      evaluateTaskActionPolicy(subject, {
        permission: { permissionMode: 'auto', planModeEnabled: true, isCurrent: () => true },
      }),
    ).toMatchObject({ verdict: 'deny' });
    expect(
      evaluateTaskActionPolicy(subject, {
        permission: { permissionMode: 'bypassPermissions', planModeEnabled: false, isCurrent: () => true },
      }),
    ).toEqual({ verdict: 'allow-runtime-permissions' });
    expect(
      evaluateTaskActionPolicy(subject, {
        permission: null,
        isReceiptReply: true,
      }),
    ).toEqual({ verdict: 'allow-receipt-route' });
  });
});

describe('External Zone Golden Compatibility Matrix for shared devices', () => {
  it.each([
    ['plan', 'plan', 'deny'], ['plan', 'ask', 'deny'], ['plan', 'bypassPermissions', 'deny'],
    ['ask', 'plan', 'deny'], ['ask', 'ask', 'ask'], ['ask', 'bypassPermissions', 'ask'],
    ['bypassPermissions', 'plan', 'deny'], ['bypassPermissions', 'ask', 'deny'],
    ['bypassPermissions', 'bypassPermissions', 'allow'],
  ] as const)('limits %s to the grant %s', (mode, maximum, expected) => {
    const subject = adaptDeviceShareToExecutionSubject({ mode, maximum });
    expect(subject).toMatchObject({
      zone: 'external', surface: 'device-share-guest',
      policy: { tier: expected === 'allow' ? 'trusted' : expected === 'ask' ? 'ask-guest' : 'read-only' },
    });
    for (const capability of ALL_CAPABILITIES) {
      expect(evaluateCapabilityPolicy(subject, capability).verdict).toBe(capability === 'workspaceWrite' ? expected : 'deny');
    }
  });
});

describe('External Zone Golden Compatibility Matrix across all 7 legacy adapters', () => {
  const IM_CHANNELS: readonly ImBotAdapterChannel[] = [
    'feishu',
    'telegram',
    'wechat',
    'discord',
    'wecom',
    'dingtalk',
    'imessage',
  ];

  it('maps self-built IM bot owners to Self Zone and guests to channel-compatible External Zone policies', () => {
    for (const channel of IM_CHANNELS) {
      const owner = adaptImBotToExecutionSubject({
        channel,
        isOwner: true,
        chatKind: 'group',
        companion: false,
      });
      expect(owner.zone).toBe('self');
      expect(evaluateTurnExecutionPolicy(owner, { taskPermissionMode: 'auto' })).toMatchObject({
        attachTurnPolicy: false,
        hardDenyDestructive: false,
        forceConfirmProfile: 'none',
      });

      const guest = adaptImBotToExecutionSubject({
        channel,
        isOwner: false,
        chatKind: 'group',
        companion: false,
      });
      expect(guest.zone).toBe('external');
      const turn = evaluateTurnExecutionPolicy(guest, { taskPermissionMode: 'auto' });
      expect(turn.attachTurnPolicy).toBe(true);
      expect(turn.hardDenyDestructive).toBe(true);
      expect(turn.forceConfirmProfile).toBe(
        channel === 'feishu' ? 'guest-mutating' : 'guest-destructive',
      );
      expect(turn.confirmationSurface).toBe(channel === 'imessage' ? 'desktop' : 'channel');
      expect(evaluateCapabilityPolicy(guest, 'taskActions').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(guest, 'outboundIm').allowed).toBe(false);
    }

    const wechatUnknownDm = adaptImBotToExecutionSubject({
      channel: 'wechat',
      chatKind: 'direct',
    });
    expect(evaluateTurnExecutionPolicy(wechatUnknownDm, { taskPermissionMode: 'auto' })).toMatchObject({
      attachTurnPolicy: true,
      forceConfirmProfile: 'destructive',
      autoReviewContext: { requesterAuthority: 'unknown', source: 'direct' },
    });
  });

  it('answers the mode cap and the Full access exemption for every IM bot turn', () => {
    const skipsInFullAccess = new Set<ImBotAdapterChannel>(['feishu', 'telegram', 'discord', 'imessage']);
    for (const channel of IM_CHANNELS) {
      for (const companion of [false, true]) {
        for (const guestCapped of [false, true]) {
          const guest = { channel, isOwner: false, chatKind: 'group' as const, companion, guestCapped };
          const label = JSON.stringify(guest);
          for (const mode of PERMISSION_MODES) {
            const turn = evaluateTurnExecutionPolicy(adaptImBotToExecutionSubject(guest), {
              taskPermissionMode: mode,
              guestCapped,
            });
            const skipped = mode === 'bypassPermissions' && companion && !guestCapped && skipsInFullAccess.has(channel);
            expect(turn.attachTurnPolicy, `${label} ${mode}`).toBe(!skipped);
            expect(turn.permissionModeCap, `${label} ${mode}`).toBe(guestCapped ? 'auto' : undefined);
          }
          for (const configuredPermissionMode of ['ask', 'auto'] as const) {
            for (const isOwner of [false, true]) {
              expect(evaluateTurnExecutionPolicy(
                adaptImBotToExecutionSubject({ ...guest, isOwner, configuredPermissionMode }),
                { guestCapped },
              ).permissionModeCap, `${label} ${configuredPermissionMode} owner=${isOwner}`).toBe(configuredPermissionMode);
            }
          }
        }
        const owner = evaluateTurnExecutionPolicy(
          adaptImBotToExecutionSubject({ channel, isOwner: true, chatKind: 'group', companion }),
          { taskPermissionMode: 'bypassPermissions' },
        );
        expect(owner.attachTurnPolicy).toBe(false);
        expect(owner.permissionModeCap).toBeUndefined();
      }
    }
  });

  it('classifies auto-review requesters once for every engine and the reviewer', () => {
    const cases = [
      [undefined, false],
      [{ requesterAuthority: 'owner', source: 'group' }, false],
      [{ requesterAuthority: 'unknown', source: 'direct' }, false],
      [{ requesterAuthority: 'unknown', source: 'group' }, true],
      [{ requesterAuthority: 'guest', source: 'direct' }, true],
      [{ requesterAuthority: 'guest', source: 'group' }, true],
    ] as const;
    for (const [authorizationContext, external] of cases) {
      expect(isExternalAutoReviewRequester(authorizationContext)).toBe(external);
      expect(evaluateAutoReviewPolicy(adaptAutoReviewToExecutionSubject({ authorizationContext }))).toEqual({
        allowFastApprove: !external,
        allowLocalTierFastApprove: !external,
        userIntentAuthority: external ? 'guest' : 'owner',
        confirmMemoryAccess: external,
      });
    }
  });

  it('preserves official IM hook, cloud group route_key, peer inbox, plugin IM, shared task, and provider share adapters', () => {
    expect(adaptImHookToExecutionSubject({ authenticatedOwner: true }).zone).toBe('self');
    expect(adaptImHookToExecutionSubject({ authenticatedOwner: false }).zone).toBe('external');

    const groupOwner = adaptCloudGroupToExecutionSubject({
      routeKey: 'group:11111111-1111-1111-1111-111111111111:access:owner:1',
    });
    expect(groupOwner.zone).toBe('self');
    const groupRo = adaptCloudGroupToExecutionSubject({
      routeKey: 'group:11111111-1111-1111-1111-111111111111:access:tools:2:policy:ro',
    });
    expect(evaluateTurnExecutionPolicy(groupRo, { taskPermissionMode: 'bypassPermissions' }).permissionModeCap).toBe('ask');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:11111111-1111-1111-1111-111111111111:access:tools:2:policy:auto',
      ),
    ).toBe('auto');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:11111111-1111-1111-1111-111111111111:access:tools:2:policy:full',
      ),
    ).toBe('bypassPermissions');

    const peerInbox = adaptPeerInboxToExecutionSubject({ arrival: 'scheduled' });
    expect(peerInbox.zone).toBe('external');
    expect(evaluateTurnExecutionPolicy(peerInbox, { taskPermissionMode: 'bypassPermissions' })).toMatchObject({
      permissionModeCap: 'auto',
      attachTurnPolicy: true,
      forceConfirmProfile: 'guest-destructive',
      hardDenyDestructive: true,
      confirmationSurface: 'desktop',
    });

    const pluginHash = 'a'.repeat(64);
    const pluginOwner = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:owner:${pluginHash}`,
      ownerPaired: true,
      senderIsOwner: true,
    });
    expect(pluginOwner.zone).toBe('self');
    const pluginGuest = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:guest:${pluginHash}`,
      ownerPaired: true,
      senderIsOwner: false,
      allowGroupPluginTools: false,
    });
    expect(pluginGuest.zone).toBe('external');
    expect(evaluateCapabilityPolicy(pluginGuest, 'plugins').allowed).toBe(false);
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'channel',
        `im:plugin:abcdef123456:guest:${pluginHash}`,
      ),
    ).toBe('ask');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'channel',
        `im:plugin:abcdef123456:owner:${pluginHash}:auto`,
      ),
    ).toBe('auto');

    const sharedGuest = adaptSharedTaskToExecutionSubject({ isSharedGuestTurn: true });
    expect(sharedGuest.zone).toBe('external');
    expect(evaluateTurnExecutionPolicy(sharedGuest, { taskPermissionMode: 'bypassPermissions' })).toMatchObject({
      permissionModeCap: 'auto',
      forceConfirmProfile: 'guest-memory-only',
      hardDenyDestructive: false,
    });
    expect(evaluateTaskActionPolicy(sharedGuest, {})).toMatchObject({ verdict: 'deny' });

    const remoteOwner = adaptProviderShareToExecutionSubject({ isGuest: false });
    const shareGuest = adaptProviderShareToExecutionSubject({ isGuest: true });
    expect(remoteOwner.zone).toBe('self');
    expect(shareGuest.zone).toBe('external');
    expect(
      evaluateCredentialBoundary(remoteOwner, {
        usesThirdPartySharedProvider: false,
        shareTrusted: false,
      }),
    ).toEqual({ confirmCredentials: false, reason: 'self-zone' });
    expect(
      evaluateCredentialBoundary(remoteOwner, {
        usesThirdPartySharedProvider: true,
        shareTrusted: false,
      }),
    ).toEqual({ confirmCredentials: true, reason: 'untrusted-third-party-provider' });
    expect(
      evaluateCredentialBoundary(remoteOwner, {
        usesThirdPartySharedProvider: true,
        shareTrusted: true,
      }),
    ).toEqual({ confirmCredentials: false, reason: 'trusted-share' });
  });

  it('limits guest delegation to the helper send action without granting general task access', () => {
    const facts = {
      accountScopeActive: false, outlet: 'session-handoff' as const,
      sharedTaskGuest: true, sharedTaskGuestDelegation: true,
    };
    const guest = resolveHostExecutionSubject(facts);
    const action = { server: 'cindy_helper', tool: 'send_to_session' };
    const permission = { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => true };
    expect(guest.zone).toBe('external');
    expect(evaluateCapabilityPolicy(guest, 'taskActions').allowed).toBe(false);
    expect(evaluateCapabilityPolicy(guest, 'outboundIm').allowed).toBe(false);
    expect(evaluateTaskActionPolicy(guest, { action, permission }).verdict).toBe('allow-runtime-permissions');
    expect(evaluateTaskActionPolicy(guest, {
      action, permission: { ...permission, planModeEnabled: true },
      ownerDirectInput: true, isReceiptReply: true, isActiveOrcaTeam: true, isScheduledOrigin: true,
    }).verdict).toBe('deny');
    for (const other of [undefined, { ...action, server: 'cindy_orca' }, { ...action, tool: 'steer_session' }]) {
      expect(evaluateTaskActionPolicy(guest, { action: other, permission }).verdict).toBe('deny');
    }
    for (const override of [
      { sharedTaskGuestDelegation: false }, { sharedTaskGuest: false }, { channelNonOwner: true },
      { peerInboxGuest: true }, { providerShareGuest: true }, { cloudGroupMode: 'tools' as const },
      { botLinkRole: 'group', botRouteKey: 'group:unknown:guest' },
    ]) {
      const restricted = resolveHostExecutionSubject({ ...facts, ...override });
      expect(evaluateTaskActionPolicy(restricted, { action, permission }).verdict).toBe('deny');
    }
  });

  it('denies task actions in the shared-task context without attributing the refusal to automatic turns', () => {
    const permission = {
      permissionMode: 'bypassPermissions',
      planModeEnabled: false,
      isCurrent: () => true,
    };
    const sharedGuest = adaptSharedTaskToExecutionSubject({ isSharedGuestTurn: true });
    const sharedVerdict = evaluateTaskActionPolicy(sharedGuest, { permission });
    expect(sharedVerdict.verdict).toBe('deny');
    if (sharedVerdict.verdict !== 'deny') throw new Error('expected shared-task denial');
    expect(sharedVerdict.reason).not.toMatch(/automatic/i);
    expect(sharedVerdict.reason).toMatch(/shared-task context/);
    expect(sharedVerdict.reason).toMatch(/owner/);
    expect(sharedVerdict.reason).toMatch(/personal task/);

    const otherGuest = adaptPeerInboxToExecutionSubject({});
    expect(evaluateTaskActionPolicy(otherGuest, { permission })).toEqual({
      verdict: 'deny',
      reason: 'External surface "peer-inbox" is not allowed to perform task actions.',
    });
  });

  it('enforces fail-closed botLinkRole and botRouteKey attestation in resolveHostExecutionSubject', () => {
    const pluginHash = 'b'.repeat(64);
    expect(
      resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: 'group:g1:access:owner:2:thread:t1',
      }),
    ).toMatchObject({ zone: 'self', outlet: 'companion' });

    for (const guestRouteKey of [
      'group:g1:access:chat:1',
      'group:g1:access:tools:1:policy:ro',
      'group:g1:access:tools:1:mask:u1:policy:ro',
      'group:g1:access:tools:2:mask:u1:policy:auto:talk:m1',
      'group:g1:access:tools:2:policy:full:plan:p1',
      'group:g1:unknown',
      '',
    ]) {
      const subject = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: guestRouteKey,
      });
      expect(subject.zone).toBe('external');
      expect(evaluateCapabilityPolicy(subject, 'outboundIm').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(subject, 'discordPersonal').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(subject, 'taskActions').allowed).toBe(false);
    }

    expect(
      resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: null,
      }),
    ).toMatchObject({ zone: 'self', outlet: 'companion' });

    expect(
      resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'channel',
        botRouteKey: `im:plugin:abcdef123456:owner:${pluginHash}`,
      }),
    ).toMatchObject({ zone: 'self', outlet: 'companion' });

    for (const guestPluginRouteKey of [
      `im:plugin:abcdef123456:guest:${pluginHash}`,
      `im:plugin:abcdef123456:guest:${pluginHash}:ask`,
      'im:plugin:malformed',
    ]) {
      const subject = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'channel',
        botRouteKey: guestPluginRouteKey,
      });
      expect(subject.zone).toBe('external');
      expect(evaluateCapabilityPolicy(subject, 'outboundIm').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(subject, 'discordPersonal').allowed).toBe(false);
      expect(evaluateCapabilityPolicy(subject, 'taskActions').allowed).toBe(false);
    }
  });

  it('parses combined mask and policy Cloud Group route keys and preserves Plugin IM owner lane caps', () => {
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:g1:access:tools:1:mask:owner1:policy:ro',
      ),
    ).toBe('ask');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        undefined,
        'group',
        'group:g1:access:tools:1:policy:ro:thread:t1',
      ),
    ).toBe('ask');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'plan',
        'group',
        'group:g1:access:tools:1:policy:ro',
      ),
    ).toBe('plan');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:g1:access:tools:3:mask:owner1:policy:auto:talk:m9',
      ),
    ).toBe('auto');
    expect(
      effectiveBotLanePermissionModeFromPolicy(
        'bypassPermissions',
        'group',
        'group:g1:access:tools:3:mask:owner1:policy:full:personal-digest',
      ),
    ).toBe('bypassPermissions');

    const pluginHash = 'c'.repeat(64);
    const ownerAutoLane = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:owner:${pluginHash}:auto`,
      ownerPaired: true,
      senderIsOwner: true,
    });
    expect(ownerAutoLane.zone).toBe('self');
    expect(
      evaluateTurnExecutionPolicy(ownerAutoLane, { taskPermissionMode: 'bypassPermissions' }),
    ).toMatchObject({
      zone: 'self',
      permissionModeCap: 'auto',
      attachTurnPolicy: false,
      hardDenyDestructive: false,
    });

    const ownerAskLane = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:owner:${pluginHash}:ask`,
      ownerPaired: true,
      senderIsOwner: true,
    });
    expect(
      evaluateTurnExecutionPolicy(ownerAskLane, { taskPermissionMode: 'auto' }),
    ).toMatchObject({
      zone: 'self',
      permissionModeCap: 'ask',
      attachTurnPolicy: false,
      hardDenyDestructive: false,
    });
  });

  it('recomputes fresh policy verdicts cleanly across settings transitions with zero stale leakage', () => {
    const pluginHash = 'd'.repeat(64);
    const ownerKey = `im:plugin:abcdef123456:owner:${pluginHash}`;
    expect(
      adaptPluginImToExecutionSubject({ routeKey: ownerKey, ownerPaired: true, senderIsOwner: true }).zone,
    ).toBe('self');
    expect(
      adaptPluginImToExecutionSubject({ routeKey: ownerKey, ownerPaired: false, senderIsOwner: true }).zone,
    ).toBe('external');
    expect(
      adaptPluginImToExecutionSubject({ routeKey: ownerKey, ownerPaired: true, senderIsOwner: false }).zone,
    ).toBe('external');

    const groupGuestDenied = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:guest:${pluginHash}`,
      ownerPaired: true,
      senderIsOwner: false,
      allowGroupPluginTools: false,
    });
    const groupGuestAllowed = adaptPluginImToExecutionSubject({
      routeKey: `im:plugin:abcdef123456:guest:${pluginHash}`,
      ownerPaired: true,
      senderIsOwner: false,
      allowGroupPluginTools: true,
    });
    expect(evaluateCapabilityPolicy(groupGuestDenied, 'plugins').allowed).toBe(false);
    expect(evaluateCapabilityPolicy(groupGuestAllowed, 'plugins').allowed).toBe(true);

    const groupOwner = adaptCloudGroupToExecutionSubject({ mode: 'owner' });
    const groupToolsAuto = adaptCloudGroupToExecutionSubject({ mode: 'tools', guestPolicy: 'auto' });
    const groupToolsRo = adaptCloudGroupToExecutionSubject({ mode: 'tools', guestPolicy: 'ro' });
    const groupChat = adaptCloudGroupToExecutionSubject({ mode: 'chat' });
    expect(groupOwner.zone).toBe('self');
    expect(evaluateTurnExecutionPolicy(groupToolsAuto, { taskPermissionMode: 'bypassPermissions' }).permissionModeCap).toBe('auto');
    expect(evaluateTurnExecutionPolicy(groupToolsRo, { taskPermissionMode: 'bypassPermissions' }).permissionModeCap).toBe('ask');
    expect(evaluateCapabilityPolicy(groupChat, 'workspaceWrite').allowed).toBe(false);

    const peerNow = adaptPeerInboxToExecutionSubject({ arrival: 'now' });
    const peerAsk = adaptPeerInboxToExecutionSubject({ arrival: 'ask' });
    const peerScheduled = adaptPeerInboxToExecutionSubject({ arrival: 'scheduled' });
    expect(peerNow.zone === 'external' && peerNow.policy.admission).toBe('now');
    expect(peerAsk.zone === 'external' && peerAsk.policy.admission).toBe('ask');
    expect(peerScheduled.zone === 'external' && peerScheduled.policy.admission).toBe('scheduled');
  });

  it('preserves Self Zone for local-only group routes while failing closed on unknown group routes', () => {
    for (const localRoute of ['group:g1', 'group:g1:plan:p1']) {
      const ownerLocal = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: localRoute,
      });
      expect(ownerLocal.zone).toBe('self');

      const unscopedLocal = resolveHostExecutionSubject({
        accountScopeActive: false,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: localRoute,
      });
      expect(unscopedLocal.zone).toBe('external');
    }

    for (const unknownRoute of ['group:g1:access:bogus:1', 'group:g1:unknown', 'group:g1:plan:', 'group:', '']) {
      const subject = resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'companion',
        botId: 'bot-1',
        botLinkRole: 'group',
        botRouteKey: unknownRoute,
      });
      expect(subject.zone, unknownRoute).toBe('external');
    }
  });

  it('keeps createBotLanePermissionEvaluator self-contained for isolated worker evaluation', () => {
    const source = createBotLanePermissionEvaluator.toString();
    expect(source).not.toMatch(/__vite_ssr_import_|import_/);

    const instantiate = new Function(
      'const __name = (fn, name) => Object.defineProperty(fn, "name", { configurable: true, value: name });\n'
      + `return (${source})();`,
    ) as () => ReturnType<typeof createBotLanePermissionEvaluator>;
    const isolated = instantiate();

    const pluginHash = 'd'.repeat(64);
    const cases: Array<[string | undefined, string, string | null | undefined]> = [
      ['bypassPermissions', 'group', 'group:g1:access:tools:1:policy:ro'],
      ['plan', 'group', 'group:g1:access:tools:1:policy:ro'],
      [undefined, 'group', 'group:g1:access:tools:1:policy:ro:thread:t1'],
      ['bypassPermissions', 'group', 'group:g1:access:tools:1:mask:owner1:policy:ro'],
      ['bypassPermissions', 'group', 'group:g1:access:tools:2:mask:owner1:policy:auto:talk:m1'],
      ['acceptEdits', 'group', 'group:g1:access:tools:2:policy:auto'],
      ['default', 'group', 'group:g1:access:tools:2:policy:auto'],
      ['bypassPermissions', 'group', 'group:g1:access:tools:2:mask:owner1:policy:full:personal-digest'],
      ['bypassPermissions', 'channel', `im:plugin:abcdef123456:guest:${pluginHash}`],
      ['bypassPermissions', 'channel', `im:plugin:abcdef123456:owner:${pluginHash}:ask`],
      ['bypassPermissions', 'channel', `im:plugin:abcdef123456:owner:${pluginHash}:auto`],
      ['ask', 'channel', `im:plugin:abcdef123456:owner:${pluginHash}:auto`],
      ['bypassPermissions', 'channel', `im:plugin:abcdef123456:owner:${pluginHash}`],
      ['bypassPermissions', 'channel', 'im:plugin:malformed'],
    ];

    for (const [baseMode, role, routeKey] of cases) {
      expect(isolated.effectiveBotLanePermissionModeFromPolicy(baseMode, role, routeKey)).toBe(
        effectiveBotLanePermissionModeFromPolicy(baseMode, role, routeKey),
      );
    }
  });

  it('derives structured execution actors from sealed subjects with fail-closed external classification', () => {
    const ownerOutlets: readonly SelfZoneOutlet[] = [
      'desktop',
      'mobile',
      'remote-control',
      'im-owner',
      'im-hook',
      'plugin-im-owner',
      'companion',
      'cloud-group-owner',
    ];
    for (const outlet of ownerOutlets) {
      const subject = resolveHostExecutionSubject({ accountScopeActive: true, outlet });
      expect(deriveExecutionActor(subject)).toEqual({ version: 1, kind: 'owner', surface: outlet });
    }

    const automationOutlets: readonly SelfZoneOutlet[] = [
      'scheduler',
      'session-handoff',
      'plugin-task',
    ];
    for (const outlet of automationOutlets) {
      const subject = resolveHostExecutionSubject({ accountScopeActive: true, outlet });
      expect(deriveExecutionActor(subject)).toEqual({ version: 1, kind: 'automation', surface: outlet });
    }

    expect(deriveExecutionActor(adaptSharedTaskToExecutionSubject({ isSharedGuestTurn: true }))).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'shared-task',
    });
    expect(deriveExecutionActor(adaptPeerInboxToExecutionSubject())).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'peer-inbox',
    });
    expect(deriveExecutionActor(adaptProviderShareToExecutionSubject({ isGuest: true }))).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'provider-share-guest',
    });
    expect(deriveExecutionActor(resolveHostExecutionSubject({ accountScopeActive: false, outlet: 'desktop' }))).toEqual({
      version: 1,
      kind: 'unknown',
      surface: 'im-bot',
    });
    expect(() => deriveExecutionActor({ zone: 'self', outlet: 'desktop' } as unknown as ExecutionSubject))
      .toThrow(ExecutionPolicyIntegrityError);
  });

  it('supports memberPermission all with group permission matching while keeping memory and cross-task boundaries', () => {
    for (const channel of ['feishu', 'telegram', 'discord', 'wecom', 'dingtalk', 'imessage'] as const) {
      const subject = adaptImBotToExecutionSubject({
        channel,
        isOwner: false,
        chatKind: 'group',
        companion: true,
        guestCapped: true,
        memberPermission: 'all',
      });
      expect(subject.zone).toBe('external');
      expect(deriveExecutionActor(subject)).toEqual({ version: 1, kind: 'guest', surface: 'im-bot' });
      expect(evaluateCapabilityPolicy(subject, 'workspaceWrite').verdict).toBe('allow');
      expect(evaluateCapabilityPolicy(subject, 'plugins').verdict).toBe('allow');
      expect(evaluateCapabilityPolicy(subject, 'memory').verdict).toBe('ask');
      expect(evaluateCapabilityPolicy(subject, 'taskActions').verdict).toBe('deny');
      expect(evaluateCapabilityPolicy(subject, 'crossSession').verdict).toBe('deny');
      expect(evaluateCapabilityPolicy(subject, 'outboundIm').verdict).toBe('deny');

      const autoEval = evaluateTurnExecutionPolicy(subject, { taskPermissionMode: 'auto', guestCapped: true });
      expect(autoEval).toMatchObject({
        zone: 'external',
        attachTurnPolicy: true,
        forceConfirmProfile: 'guest-memory-only',
        hardDenyDestructive: false,
      });
      expect(autoEval.autoReviewContext).toBeUndefined();
      expect(autoEval.permissionModeCap).toBeUndefined();
      expect(requiresUnattachedExternalMemoryGuard(subject, autoEval)).toBe(false);

      const bypassEval = evaluateTurnExecutionPolicy(subject, {
        taskPermissionMode: 'bypassPermissions',
        guestCapped: true,
      });
      expect(bypassEval).toMatchObject({
        zone: 'external',
        attachTurnPolicy: false,
        forceConfirmProfile: 'none',
        hardDenyDestructive: false,
      });
      expect(bypassEval.permissionModeCap).toBeUndefined();
      expect(requiresUnattachedExternalMemoryGuard(subject, bypassEval)).toBe(true);
    }
  });

  it('resolves effective IM turn permission mode for widening, tightening, and default vs all member policies', () => {
    const ownerWidened = adaptImBotToExecutionSubject({
      channel: 'feishu',
      isOwner: true,
      chatKind: 'group',
      companion: true,
      configuredPermissionMode: 'bypassPermissions',
    });
    expect(resolveImTurnEffectivePermissionMode(ownerWidened, {
      basePermissionMode: 'ask',
      configuredPermissionMode: 'bypassPermissions',
    })).toBe('bypassPermissions');

    const guestDefaultWidened = adaptImBotToExecutionSubject({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      configuredPermissionMode: 'bypassPermissions',
      memberPermission: 'default',
    });
    expect(resolveImTurnEffectivePermissionMode(guestDefaultWidened, {
      basePermissionMode: 'ask',
      configuredPermissionMode: 'bypassPermissions',
      guestCapped: true,
    })).toBe('auto');

    const guestAllWidened = adaptImBotToExecutionSubject({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      configuredPermissionMode: 'bypassPermissions',
      memberPermission: 'all',
    });
    expect(resolveImTurnEffectivePermissionMode(guestAllWidened, {
      basePermissionMode: 'ask',
      configuredPermissionMode: 'bypassPermissions',
      guestCapped: true,
    })).toBe('bypassPermissions');

    const guestAllTightened = adaptImBotToExecutionSubject({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      configuredPermissionMode: 'ask',
      memberPermission: 'all',
    });
    expect(resolveImTurnEffectivePermissionMode(guestAllTightened, {
      basePermissionMode: 'bypassPermissions',
      configuredPermissionMode: 'ask',
      guestCapped: true,
    })).toBe('ask');
  });
});
