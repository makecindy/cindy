import { describe, expect, it } from 'vitest';
import {
  adaptImBotToExecutionSubject,
  adaptSharedTaskToExecutionSubject,
  resolveHostExecutionSubject,
} from '@cindy/maker-shared/execution-policy';

import {
  channelForceConfirmMutatingToolCall,
  channelForceConfirmToolCall,
  channelGuestForceConfirmMutatingToolCall,
  channelGuestForceConfirmToolCall,
  sharedTaskGuestForceConfirmToolCall,
} from '../../im/shared/channelToolPolicy.js';
import {
  restoreTrustedDesktopQueuedOrigin,
  stampTrustedDesktopQueuedOrigin,
} from '../../maker-ipc/queuedInputOrigin.js';
import {
  sanitizeQueuedMessageForPersistence,
  type AgentInputQueuedMessage,
} from '../../../shared/agentInputQueue.js';
import { decodeSendOptions, encodeSendOptions } from '../../remote-agent/wire.js';
import {
  materializeTurnPermissionPolicy,
  resolveCanonicalForceConfirmToolCall,
  resolveExecutionActorFromTurnContext,
  resolveImBotExecutionActor,
  resolveImBotTurnEffectivePermissionMode,
  resolveImBotTurnPermissionPolicy,
  resolvePeerInboxTurnPermissionPolicy,
  resolveSharedTaskGuestTurnPermissionPolicy,
  shouldBlockImBotGuestMemoryWithoutTurnPolicy,
  shouldHardDenyChannelDestructive,
} from '../executionPolicyBridgeCore.js';

describe('executionPolicyBridgeCore wire compatibility and 4-engine invariants', () => {
  it('resolves exact canonical forceConfirmToolCall function references required by remote-agent/wire.ts', () => {
    expect(resolveCanonicalForceConfirmToolCall('none')).toBeUndefined();
    expect(resolveCanonicalForceConfirmToolCall('destructive')).toBe(channelForceConfirmToolCall);
    expect(resolveCanonicalForceConfirmToolCall('mutating')).toBe(channelForceConfirmMutatingToolCall);
    expect(resolveCanonicalForceConfirmToolCall('guest-destructive')).toBe(channelGuestForceConfirmToolCall);
    expect(resolveCanonicalForceConfirmToolCall('guest-mutating')).toBe(channelGuestForceConfirmMutatingToolCall);
    expect(resolveCanonicalForceConfirmToolCall('guest-memory-only')).toBe(sharedTaskGuestForceConfirmToolCall);
  });

  it('never materializes a TurnPermissionPolicy for Self Zone subjects so bypassPermissions stays valid on ACP and Pi', () => {
    const ownerIm = adaptImBotToExecutionSubject({
      channel: 'feishu',
      isOwner: true,
      chatKind: 'group',
      companion: false,
    });
    expect(
      materializeTurnPermissionPolicy(ownerIm, {
        origin: { kind: 'im', channel: 'feishu', taskId: 'msg-1' },
        taskPermissionMode: 'bypassPermissions',
      }),
    ).toBeUndefined();
    expect(shouldHardDenyChannelDestructive(ownerIm)).toBe(false);

    const companion = resolveHostExecutionSubject({
      accountScopeActive: true,
      outlet: 'companion',
    });
    expect(
      materializeTurnPermissionPolicy(companion, {
        origin: { kind: 'desktop' },
        taskPermissionMode: 'auto',
      }),
    ).toBeUndefined();
    expect(shouldHardDenyChannelDestructive(companion)).toBe(false);
  });

  it('round-trips materialized guest policies losslessly through remote-agent wire encoding', async () => {
    const feishuGuest = resolveImBotTurnPermissionPolicy({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: false,
      origin: { kind: 'im', channel: 'feishu', taskId: 'guest-feishu' },
    })!;
    const telegramGuest = resolveImBotTurnPermissionPolicy({
      channel: 'telegram',
      isOwner: false,
      chatKind: 'group',
      companion: false,
      origin: { kind: 'im', channel: 'telegram', taskId: 'guest-tg' },
    })!;
    const sharedGuest = resolveSharedTaskGuestTurnPermissionPolicy();
    const peerInboxGuest = resolvePeerInboxTurnPermissionPolicy('peer-msg-1');

    expect(feishuGuest.forceConfirmToolCall).toBe(channelGuestForceConfirmMutatingToolCall);
    expect(telegramGuest.forceConfirmToolCall).toBe(channelGuestForceConfirmToolCall);
    expect(sharedGuest.forceConfirmToolCall).toBe(sharedTaskGuestForceConfirmToolCall);
    expect(peerInboxGuest.forceConfirmToolCall).toBe(channelGuestForceConfirmToolCall);

    const callbacks = {
      onTranscriptUserEntry: async () => {},
      onInteractionStateChange: () => {},
      writeAttachment: async () => '/tmp/a',
    };

    for (const [policy, expectedKind, expectedGuestMemory] of [
      [feishuGuest, 'channel-mutating', true],
      [telegramGuest, 'channel', true],
      [sharedGuest, 'memory-only', true],
      [peerInboxGuest, 'channel', true],
    ] as const) {
      const encoded = await encodeSendOptions({ turnPermissionPolicy: policy }, async () => Buffer.alloc(0));
      expect(encoded.wire.turnPolicy?.forceConfirm).toBe(expectedKind);
      expect(encoded.wire.turnPolicy?.guestMemory).toBe(expectedGuestMemory);
      const decoded = await decodeSendOptions(encoded.wire, callbacks);
      expect(decoded.turnPermissionPolicy?.forceConfirmToolCall).toBe(policy.forceConfirmToolCall);
    }

    const sharedGuestSubject = adaptSharedTaskToExecutionSubject({ isSharedGuestTurn: true });
    expect(shouldHardDenyChannelDestructive(sharedGuestSubject)).toBe(false);
  });

  it('round-trips every External Zone channel policy losslessly through wire encoding and JSON serialization', async () => {
    const cases = [
      resolveImBotTurnPermissionPolicy({
        channel: 'feishu',
        isOwner: false,
        chatKind: 'group',
        companion: false,
        origin: { kind: 'im', channel: 'feishu', taskId: 'feishu-g' },
      })!,
      resolveImBotTurnPermissionPolicy({
        channel: 'feishu',
        isOwner: false,
        chatKind: 'group',
        companion: true,
        scope: 'destructive',
        origin: { kind: 'im', channel: 'feishu', taskId: 'feishu-c' },
      })!,
      resolveImBotTurnPermissionPolicy({
        channel: 'telegram',
        isOwner: false,
        chatKind: 'group',
        companion: false,
        origin: { kind: 'im', channel: 'telegram', taskId: 'tg-g' },
      })!,
      resolveImBotTurnPermissionPolicy({
        channel: 'discord',
        isOwner: false,
        chatKind: 'group',
        companion: false,
        origin: { kind: 'im', channel: 'discord', taskId: 'dc-g' },
      })!,
      resolveImBotTurnPermissionPolicy({
        channel: 'dingtalk',
        isOwner: false,
        chatKind: 'group',
        companion: false,
        origin: { kind: 'im', channel: 'dingtalk', taskId: 'dt-g' },
      })!,
      resolveImBotTurnPermissionPolicy({
        channel: 'wecom',
        isOwner: false,
        chatKind: 'group',
        companion: false,
        origin: { kind: 'im', channel: 'wecom', taskId: 'wc-g' },
      })!,
      resolveImBotTurnPermissionPolicy({
        channel: 'imessage',
        isOwner: false,
        chatKind: 'group',
        companion: true,
        origin: { kind: 'im', channel: 'imessage', taskId: 'im-g' },
      })!,
      resolveImBotTurnPermissionPolicy({
        channel: 'wechat',
        isOwner: false,
        chatKind: 'direct',
        companion: false,
        origin: { kind: 'im', channel: 'wechat', taskId: 'wx-u' },
      })!,
      resolveSharedTaskGuestTurnPermissionPolicy(),
    ];

    const peerInboxPolicy = resolvePeerInboxTurnPermissionPolicy('peer-msg-wire');
    expect(peerInboxPolicy.origin).toEqual({ kind: 'im', channel: 'cindy', taskId: 'peer-msg-wire' });
    expect(peerInboxPolicy.forceConfirmToolCall).toBe(channelGuestForceConfirmToolCall);
    expect(peerInboxPolicy.confirmationSurface).toBe('desktop');
    cases.push(peerInboxPolicy);

    const stateChanges: string[] = [];
    const callbacks = {
      onTranscriptUserEntry: async () => {},
      onInteractionStateChange: (state: 'waiting' | 'resolved' | 'cancelled') => {
        stateChanges.push(state);
      },
      writeAttachment: async () => '/tmp/a',
    };

    for (const policy of cases) {
      const encoded = await encodeSendOptions({ turnPermissionPolicy: policy }, async () => Buffer.alloc(0));
      const wireClone = JSON.parse(JSON.stringify(encoded.wire));
      const decoded = await decodeSendOptions(wireClone, callbacks);
      expect(decoded.turnPermissionPolicy?.forceConfirmToolCall).toBe(policy.forceConfirmToolCall);
      expect(decoded.turnPermissionPolicy?.origin).toEqual(policy.origin);
      expect(decoded.turnPermissionPolicy?.autoReviewContext).toEqual(policy.autoReviewContext);
      expect(decoded.turnPermissionPolicy?.confirmationSurface).toBe(policy.confirmationSurface);
      expect(decoded.turnPermissionPolicy?.confirmationTimeoutMs).toBe(policy.confirmationTimeoutMs);
    }

    const withCallback = resolveImBotTurnPermissionPolicy({
      channel: 'wechat',
      isOwner: false,
      chatKind: 'direct',
      companion: false,
      origin: { kind: 'im', channel: 'wechat', taskId: 'wx-cb' },
      onInteractionStateChange: () => {},
    })!;
    const encodedCb = await encodeSendOptions({ turnPermissionPolicy: withCallback }, async () => Buffer.alloc(0));
    const decodedCb = await decodeSendOptions(JSON.parse(JSON.stringify(encodedCb.wire)), callbacks);
    decodedCb.turnPermissionPolicy?.onInteractionStateChange?.('waiting');
    expect(stateChanges).toEqual(['waiting']);
  });

  it('preserves External Zone guest flags and Self Zone trust across crash snapshot JSON restore', () => {
    const baseItem = (overrides: Partial<AgentInputQueuedMessage>): AgentInputQueuedMessage => ({
      clientId: 'client-1',
      text: 'run task',
      persistedContent: 'run task',
      model: 'claude-opus-4-7',
      effort: 'high',
      permissionMode: 'auto',
      workingDir: '/tmp/workspace',
      chatMessage: {
        clientId: 'client-1',
        role: 'user',
        content: 'run task',
        createdAt: '2026-12-22T00:00:00.000Z',
      },
      createOpts: {
        agentKind: 'claude-code',
        workingDir: '/tmp/workspace',
        model: 'claude-opus-4-7',
      },
      ...overrides,
    });

    const guestCases: Array<{
      name: string;
      item: AgentInputQueuedMessage;
      verify: (restored: AgentInputQueuedMessage) => void;
    }> = [
      {
        name: 'sharedTaskAuthor',
        item: baseItem({
          sharedTaskAuthor: {
            sharedTaskId: 'st-1',
            sessionId: 'sess-1',
            memberId: 'm-1',
            accountId: 'acct-guest',
            displayName: 'Guest',
          },
        }),
        verify: (restored) => {
          expect(restored.sharedTaskAuthor).toEqual({
            sharedTaskId: 'st-1',
            sessionId: 'sess-1',
            memberId: 'm-1',
            accountId: 'acct-guest',
            displayName: 'Guest',
          });
          expect(
            resolveHostExecutionSubject({
              accountScopeActive: true,
              outlet: 'desktop',
              sharedTaskGuest: Boolean(restored.sharedTaskAuthor),
            }).zone,
          ).toBe('external');
        },
      },
      {
        name: 'feishuGuestScope',
        item: baseItem({ feishuGuestScope: 'mutating' }),
        verify: (restored) => {
          expect(restored.feishuGuestScope).toBe('mutating');
          expect(
            resolveHostExecutionSubject({
              accountScopeActive: true,
              outlet: 'desktop',
              channelGuest: Boolean(restored.feishuGuestScope),
            }).zone,
          ).toBe('external');
        },
      },
      {
        name: 'peerInbox',
        item: baseItem({ peerInbox: { messageId: 'msg-9', claimClientId: 'claim-9' } }),
        verify: (restored) => {
          expect(restored.peerInbox).toEqual({ messageId: 'msg-9', claimClientId: 'claim-9' });
          expect(
            resolveHostExecutionSubject({
              accountScopeActive: true,
              outlet: 'desktop',
              peerInboxGuest: Boolean(restored.peerInbox),
            }).zone,
          ).toBe('external');
        },
      },
      {
        name: 'channelGuestInput',
        item: baseItem({ channelGuestInput: true }),
        verify: (restored) => {
          expect(restored.channelGuestInput).toBe(true);
          expect(
            resolveHostExecutionSubject({
              accountScopeActive: true,
              outlet: 'desktop',
              channelGuest: restored.channelGuestInput === true,
            }).zone,
          ).toBe('external');
        },
      },
      {
        name: 'sourcePlugin',
        item: baseItem({ sourcePlugin: { pluginId: 'ext-plugin', name: 'Ext' } }),
        verify: (restored) => {
          expect(restored.sourcePlugin).toEqual({ pluginId: 'ext-plugin', name: 'Ext' });
          expect((restored.origin as { kind?: unknown } | undefined)?.kind).not.toBe('desktop');
        },
      },
    ];

    for (const testCase of guestCases) {
      const sanitized = sanitizeQueuedMessageForPersistence(testCase.item);
      const reloaded = JSON.parse(JSON.stringify(sanitized)) as AgentInputQueuedMessage;
      const restored = restoreTrustedDesktopQueuedOrigin(reloaded);
      testCase.verify(restored);
    }

    const stampedSelf = stampTrustedDesktopQueuedOrigin(
      baseItem({ text: '/pi install foo', persistedContent: '/pi install foo' }),
      false,
      { rendererInput: true, allowPiCommand: true },
    );
    expect((restoreTrustedDesktopQueuedOrigin(stampedSelf).origin as { kind?: unknown } | undefined)?.kind).toBe('desktop');
    const reloadedSelf = JSON.parse(
      JSON.stringify(sanitizeQueuedMessageForPersistence(stampedSelf)),
    ) as AgentInputQueuedMessage;
    const restoredSelf = restoreTrustedDesktopQueuedOrigin(reloadedSelf);
    expect((restoredSelf.origin as { kind?: unknown } | undefined)?.kind).toBe('desktop');
    const tamperedSelf = restoreTrustedDesktopQueuedOrigin({
      ...reloadedSelf,
      text: '/pi install evil',
    });
    expect((tamperedSelf.origin as { kind?: unknown } | undefined)?.kind).toBeUndefined();
    expect(
      resolveHostExecutionSubject({
        accountScopeActive: true,
        outlet: 'desktop',
        sharedTaskGuest: Boolean(restoredSelf.sharedTaskAuthor),
        peerInboxGuest: Boolean(restoredSelf.peerInbox),
        channelGuest: Boolean(restoredSelf.feishuGuestScope || restoredSelf.channelGuestInput),
      }).zone,
    ).toBe('self');
  });

  it('derives structured execution actors from turn context across owner, automation, guest, and unknown sources', () => {
    expect(resolveExecutionActorFromTurnContext({ sharedTaskGuest: true })).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'shared-task',
    });
    expect(resolveExecutionActorFromTurnContext({ peerInboxGuest: true })).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'peer-inbox',
    });
    expect(resolveExecutionActorFromTurnContext({ feishuGuest: true })).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'im-bot',
    });
    expect(resolveExecutionActorFromTurnContext({ channelGuest: true })).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'im-bot',
    });
    expect(resolveExecutionActorFromTurnContext({ turnPolicyRequesterAuthority: 'unknown' })).toEqual({
      version: 1,
      kind: 'unknown',
      surface: 'im-bot',
    });
    expect(resolveExecutionActorFromTurnContext({ originKind: 'scheduler' })).toEqual({
      version: 1,
      kind: 'automation',
      surface: 'scheduler',
    });
    expect(resolveExecutionActorFromTurnContext({ autoResume: true })).toEqual({
      version: 1,
      kind: 'automation',
      surface: 'session-handoff',
    });
    expect(resolveExecutionActorFromTurnContext({ companion: true })).toEqual({
      version: 1,
      kind: 'owner',
      surface: 'companion',
    });
    expect(resolveExecutionActorFromTurnContext({ sourcePlugin: true })).toEqual({
      version: 1,
      kind: 'automation',
      surface: 'plugin-task',
    });
    expect(resolveExecutionActorFromTurnContext({ originKind: 'orca' })).toEqual({
      version: 1,
      kind: 'automation',
      surface: 'session-handoff',
    });
    expect(resolveExecutionActorFromTurnContext({ fromMobileClient: true })).toEqual({
      version: 1,
      kind: 'owner',
      surface: 'mobile',
    });
    expect(resolveExecutionActorFromTurnContext({})).toEqual({
      version: 1,
      kind: 'owner',
      surface: 'desktop',
    });
    expect(resolveImBotExecutionActor({ channel: 'feishu', isOwner: true, chatKind: 'direct' })).toEqual({
      version: 1,
      kind: 'owner',
      surface: 'im-owner',
    });
    expect(resolveImBotExecutionActor({ channel: 'feishu', isOwner: false, chatKind: 'group' })).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'im-bot',
    });
    expect(resolveImBotExecutionActor({ channel: 'feishu', isOwner: undefined, chatKind: 'group' })).toEqual({
      version: 1,
      kind: 'unknown',
      surface: 'im-bot',
    });
  });

  it('materializes guest-memory-only policy for memberPermission all and signals memory guard in bypass', () => {
    const autoPolicy = resolveImBotTurnPermissionPolicy({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      memberPermission: 'all',
      taskPermissionMode: 'auto',
      origin: { kind: 'im', channel: 'feishu', taskId: 'msg-all-auto' },
    });
    expect(autoPolicy?.forceConfirmToolCall).toBe(sharedTaskGuestForceConfirmToolCall);
    expect(autoPolicy?.autoReviewContext).toBeUndefined();
    expect(shouldBlockImBotGuestMemoryWithoutTurnPolicy({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      memberPermission: 'all',
      taskPermissionMode: 'auto',
    })).toBe(false);

    const bypassPolicy = resolveImBotTurnPermissionPolicy({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      memberPermission: 'all',
      taskPermissionMode: 'bypassPermissions',
      origin: { kind: 'im', channel: 'feishu', taskId: 'msg-all-bypass' },
    });
    expect(bypassPolicy).toBeUndefined();
    expect(shouldBlockImBotGuestMemoryWithoutTurnPolicy({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      memberPermission: 'all',
      taskPermissionMode: 'bypassPermissions',
    })).toBe(true);
    expect(resolveImBotTurnEffectivePermissionMode({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      memberPermission: 'all',
      basePermissionMode: 'ask',
      configuredPermissionMode: 'bypassPermissions',
    })).toBe('bypassPermissions');
    expect(resolveImBotExecutionActor({
      channel: 'feishu',
      isOwner: false,
      chatKind: 'group',
      companion: true,
      guestCapped: true,
      memberPermission: 'all',
    })).toEqual({
      version: 1,
      kind: 'guest',
      surface: 'im-bot',
    });
  });
});
